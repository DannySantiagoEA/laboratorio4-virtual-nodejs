/**
 * Modulo de insercion periodica en MySQL para el Puente 1 (RS232 -> MySQL).
 * Tarea #8 (HU-02):
 *   - Persiste periodicamente los 4 canales analogicos (0-3) en `lecturas_analogicas`.
 *   - Persiste periodicamente los 2 canales digitales  (0-1) en `lecturas_digitales`.
 *   - Asocia cada muestra a su tiempo relativo (tiempo_seg) y marca temporal exacta (fecha_hora).
 *   - Rechaza datos incompletos/nulos y evita solapamiento de escrituras SQL.
 */

const {EventEmitter} = require('events');
const {pool} = require('../config/db');
const {
    LAB4_ANALOG_COUNT,
    LAB4_DIGITAL_COUNT,
    formatearTimestampMySQL
} = require('./frameParser');

const SQL_CREATE_ANALOG = `
  CREATE TABLE IF NOT EXISTS lecturas_analogicas (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    canal TINYINT UNSIGNED NOT NULL,
    valor DECIMAL(6,3) NOT NULL,
    tiempo_seg DECIMAL(10,3) NOT NULL,
    fecha_hora DATETIME(3) NOT NULL,
    INDEX idx_analog_canal_id (canal, id),
    INDEX idx_analog_fecha (fecha_hora)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`;

const SQL_CREATE_DIGITAL = `
  CREATE TABLE IF NOT EXISTS lecturas_digitales (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    canal TINYINT UNSIGNED NOT NULL,
    valor TINYINT(1) NOT NULL,
    tiempo_seg DECIMAL(10,3) NOT NULL,
    fecha_hora DATETIME(3) NOT NULL,
    INDEX idx_digital_canal_id (canal, id),
    INDEX idx_digital_fecha (fecha_hora)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`;

const SQL_CREATE_SALIDAS = `
  CREATE TABLE IF NOT EXISTS salidas_digitales (
    canal TINYINT UNSIGNED PRIMARY KEY,
    estado TINYINT(1) NOT NULL DEFAULT 0,
    actualizado_en DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`;

const SQL_INSERT_4_ANALOGICAS = `
  INSERT INTO lecturas_analogicas (canal, valor, tiempo_seg, fecha_hora)
  VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)
`;

const SQL_INSERT_2_DIGITALES = `
  INSERT INTO lecturas_digitales (canal, valor, tiempo_seg, fecha_hora)
  VALUES (?, ?, ?, ?), (?, ?, ?, ?)
`;

class DbWriter extends EventEmitter {
    /**
     * @param {Object} [options]
     * @param {number} [options.intervalMs=200] Periodo de insercion en milisegundos.
     * @param {boolean} [options.autoInitSchema=true] Crea tablas si aun no existen en MySQL.
     */
    constructor(options = {}) {
        super();

        const envInterval = Number(process.env.DB_INSERT_INTERVAL_MS);
        const optInterval = Number(options.intervalMs);
        const interval = Number.isFinite(optInterval)
                ? optInterval
                : Number.isFinite(envInterval)
                ? envInterval
                : 200;

        this.intervalMs = Math.max(50, interval);

        if (typeof options.autoInitSchema === 'boolean') {
            this.autoInitSchema = options.autoInitSchema;
        } else {
            this.autoInitSchema = (process.env.DB_AUTO_INIT_SCHEMA || 'true').toLowerCase() !== 'false';
        }

        this.timer = null;
        this.ultimaTramaPendiente = null;
        this.tieneNuevaTrama = false;
        this.escribiendo = false;
        this.promesaEscrituraActiva = null;
        this.epochInicioSesion = null;

        this.stats = {
            tramasRecibidas: 0,
            tramasRechazadas: 0,
            tramasOmitidasPorPeriodo: 0,
            ciclosInsertados: 0,
            filasAnalogicasInsertadas: 0,
            filasDigitalesInsertadas: 0,
            erroresDb: 0
        };
    }

    /**
     * Garantiza que las tablas necesarias existan en la base de datos configurada.
     */
    async asegurarEsquema() {
        await pool.query(SQL_CREATE_ANALOG);
        await pool.query(SQL_CREATE_DIGITAL);
        await pool.query(SQL_CREATE_SALIDAS);
        await pool.query('INSERT IGNORE INTO salidas_digitales (canal, estado) VALUES (0, 0), (1, 0)');
    }

    /**
     * Valida estrictamente que la trama tenga 4 canales analogicos finitos y
     * 2 canales digitales en {0, 1} con timestamp valido (Escenario 2 de HU-02).
     *
     * @param {Object} trama
     * @returns {boolean}
     */
    esTramaValida(trama) {
        if (!trama || typeof trama !== 'object') {
            return false;
        }

        if (
                !Array.isArray(trama.analogChannels) ||
                trama.analogChannels.length !== LAB4_ANALOG_COUNT
                ) {
            return false;
        }

        if (
                !Array.isArray(trama.digitalChannels) ||
                trama.digitalChannels.length !== LAB4_DIGITAL_COUNT
                ) {
            return false;
        }

        const analogOk = trama.analogChannels.every(
                (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0
        );
        const digitalOk = trama.digitalChannels.every((d) => d === 0 || d === 1);

        return analogOk && digitalOk;
    }

    /**
     * Arranca el temporizador de insercion periodica hacia MySQL.
     */
    async iniciar() {
        if (this.timer) {
            return;
        }

        if (this.autoInitSchema) {
            await this.asegurarEsquema();
        }

        this.epochInicioSesion = Date.now();
        this.timer = setInterval(() => {
            this._procesarCicloPeriodico();
        }, this.intervalMs);
    }

    /**
     * Recibe cada trama valida decodificada desde SerialManager y la deja lista
     * para el siguiente ciclo periodico de escritura en MySQL.
     *
     * @param {Object} trama
     * @returns {boolean}
     */
    registrarTrama(trama) {
        if (!this.esTramaValida(trama)) {
            this.stats.tramasRechazadas += 1;
            this.emit('rejected', {
                reason: 'Trama con valores nulos, NaN o longitud invalida',
                trama
            });
            return false;
        }

        this.stats.tramasRecibidas += 1;

        // Si ya habia una trama pendiente sin escribir, se reemplaza por la mas fresca
        if (this.tieneNuevaTrama) {
            this.stats.tramasOmitidasPorPeriodo += 1;
        }

        this.ultimaTramaPendiente = trama;
        this.tieneNuevaTrama = true;
        return true;
    }

    /**
     * Ciclo disparado por setInterval cada `intervalMs`.
     */
    _procesarCicloPeriodico() {
        if (this.escribiendo || !this.tieneNuevaTrama || !this.ultimaTramaPendiente) {
            return;
        }

        const tramaAInsertar = this.ultimaTramaPendiente;
        this.tieneNuevaTrama = false;
        this.escribiendo = true;

        this.promesaEscrituraActiva = this.insertarTrama(tramaAInsertar)
                .then((resultado) => {
                    this.emit('inserted', resultado);
                })
                .catch((error) => {
                    this.stats.erroresDb += 1;
                    this.emit('error', error);
                })
                .finally(() => {
                    this.escribiendo = false;
                    this.promesaEscrituraActiva = null;
                });
    }

    /**
     * Inserta atomicamente en una transaccion MySQL los 4 canales analogicos (0-3)
     * y los 2 canales digitales (0-1) de una trama con el mismo timestamp.
     *
     * @param {Object} trama
     * @returns {Promise<Object>}
     */
    async insertarTrama(trama) {
        if (!this.esTramaValida(trama)) {
            this.stats.tramasRechazadas += 1;
            throw new Error('Trama invalida: se aborto la insercion para evitar datos nulos en MySQL.');
        }

        if (this.epochInicioSesion === null) {
            this.epochInicioSesion = typeof trama.epochMs === 'number' ? trama.epochMs : Date.now();
        }

        const epochActual = typeof trama.epochMs === 'number' ? trama.epochMs : Date.now();
        const tiempoSeg = Number(Math.max(0, (epochActual - this.epochInicioSesion) / 1000).toFixed(3));
        const fechaHora =
                typeof trama.timestamp === 'string' && trama.timestamp.length >= 19
                ? trama.timestamp
                : formatearTimestampMySQL(new Date(epochActual));

        const paramsAnalogicos = [];
        for (let canal = 0; canal < LAB4_ANALOG_COUNT; canal += 1) {
            paramsAnalogicos.push(
                    canal,
                    Number(trama.analogChannels[canal].toFixed(3)),
                    tiempoSeg,
                    fechaHora
                    );
        }

        const paramsDigitales = [];
        for (let canal = 0; canal < LAB4_DIGITAL_COUNT; canal += 1) {
            paramsDigitales.push(canal, trama.digitalChannels[canal], tiempoSeg, fechaHora);
        }

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const [resAnalog] = await connection.execute(SQL_INSERT_4_ANALOGICAS, paramsAnalogicos);
            const [resDigital] = await connection.execute(SQL_INSERT_2_DIGITALES, paramsDigitales);

            await connection.commit();

            this.stats.ciclosInsertados += 1;
            this.stats.filasAnalogicasInsertadas += resAnalog.affectedRows;
            this.stats.filasDigitalesInsertadas += resDigital.affectedRows;

            return {
                ciclo: this.stats.ciclosInsertados,
                sequence: trama.sequence || this.stats.ciclosInsertados,
                tiempoSeg,
                fechaHora,
                analogChannels: [...trama.analogChannels],
                digitalChannels: [...trama.digitalChannels],
                filasInsertadas: resAnalog.affectedRows + resDigital.affectedRows
            };
        } catch (error) {
            try {
                await connection.rollback();
            } catch (_rollbackErr) {
                // Ignorar fallo secundario si la conexion ya se perdio
            }
            throw error;
        } finally {
            connection.release();
        }
    }

    /**
     * Detiene el temporizador periodico, espera cualquier transaccion activa y
     * opcionalmente guarda la ultima trama recibida antes de cerrar.
     *
     * @param {boolean} [flushPendiente=true]
     */
    async detener(flushPendiente = true) {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }

        if (this.promesaEscrituraActiva) {
            await this.promesaEscrituraActiva;
        }

        if (flushPendiente && this.tieneNuevaTrama && this.ultimaTramaPendiente) {
            const ultima = this.ultimaTramaPendiente;
            this.tieneNuevaTrama = false;
            try {
                const res = await this.insertarTrama(ultima);
                this.emit('inserted', res);
            } catch (error) {
                this.stats.erroresDb += 1;
                this.emit('error', error);
            }
    }
    }

    /**
     * Limpia las tablas de lecturas (util para pruebas automatizadas limpias).
     */
    async limpiarLecturas() {
        await pool.query('TRUNCATE TABLE lecturas_analogicas');
        await pool.query('TRUNCATE TABLE lecturas_digitales');
    }

    getEstadisticas() {
        return {...this.stats, intervalMs: this.intervalMs};
    }
}

module.exports = {
    DbWriter
};