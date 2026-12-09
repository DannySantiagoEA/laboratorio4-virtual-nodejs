/**
 * Monitor de la tabla `salidas_digitales` en MySQL para el Puente 1 (MySQL -> RS232).
 * HU-03 (Tarea #14 y enlace con consulta periodica):
 *   - Consulta `salidas_digitales` (canales 0 y 1) sin bloquear la recepcion RS232.
 *   - Detecta cambios en salida 0 o salida 1 y dispara `serialManager.enviarComandoSalidas(...)`.
 *   - Evita envios redundantes cuando el estado en MySQL no ha cambiado.
 */

const {EventEmitter} = require('events');
const {pool, query} = require('../config/db');

const SQL_CREATE_SALIDAS = `
  CREATE TABLE IF NOT EXISTS salidas_digitales (
    canal TINYINT UNSIGNED PRIMARY KEY,
    estado TINYINT(1) NOT NULL DEFAULT 0,
    actualizado_en DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`;

const SQL_SELECT_SALIDAS = `
  SELECT canal, estado
  FROM salidas_digitales
  WHERE canal IN (0, 1)
  ORDER BY canal ASC
`;

class OutputMonitor extends EventEmitter {
    /**
     * @param {Object} serialManager Instancia conectada de SerialManager
     * @param {Object} [options]
     * @param {number} [options.pollIntervalMs=200] Intervalo de consulta a MySQL en ms
     * @param {boolean} [options.syncOnStart=true] Envia trama inicial al arrancar para sincronizar LEDs
     * @param {boolean} [options.autoInitSchema=true] Garantiza existencia de `salidas_digitales`
     */
    constructor(serialManager, options = {}) {
        super();

        if (!serialManager || typeof serialManager.enviarComandoSalidas !== 'function') {
            throw new TypeError('OutputMonitor requiere una instancia valida de SerialManager.');
        }

        this.serialManager = serialManager;

        const envPoll = Number(process.env.DB_OUTPUT_POLL_INTERVAL_MS);
        const optPoll = Number(options.pollIntervalMs);
        const interval = Number.isFinite(optPoll)
                ? optPoll
                : Number.isFinite(envPoll)
                ? envPoll
                : 200;

        this.pollIntervalMs = Math.max(50, interval);
        this.syncOnStart = options.syncOnStart !== false;

        if (typeof options.autoInitSchema === 'boolean') {
            this.autoInitSchema = options.autoInitSchema;
        } else {
            this.autoInitSchema = (process.env.DB_AUTO_INIT_SCHEMA || 'true').toLowerCase() !== 'false';
        }

        this.timer = null;
        this.consultando = false;
        this.promesaConsultaActiva = null;
        this.ultimoEstadoAplicado = null; // [estado0, estado1]

        this.stats = {
            consultasEjecutadas: 0,
            cambiosDetectados: 0,
            consultasSinCambio: 0,
            errores: 0
        };
    }

    async asegurarTablaSalidas() {
        await pool.query(SQL_CREATE_SALIDAS);
        await pool.query('INSERT IGNORE INTO salidas_digitales (canal, estado) VALUES (0, 0), (1, 0)');
    }

    /**
     * Lee desde MySQL el par de estados [estado0, estado1].
     *
     * @returns {Promise<[0|1, 0|1]>}
     */
    async leerEstadoActualDB() {
        const filas = await query(SQL_SELECT_SALIDAS);
        const estados = [0, 0];

        for (const fila of filas) {
            const canal = Number(fila.canal);
            if (canal === 0 || canal === 1) {
                estados[canal] = Number(fila.estado) ? 1 : 0;
            }
        }

        return estados;
    }

    /**
     * Ejecuta una verificacion contra MySQL y transmite por RS232 solo si
     * cambio la salida 0, cambio la salida 1 o se solicita sincronizacion inicial.
     *
     * @param {boolean} [forzarEnvio=false]
     * @returns {Promise<Object|null>}
     */
    async verificarYDespachar(forzarEnvio = false) {
        if (this.consultando || !this.serialManager.estaConectado()) {
            return null;
        }

        this.consultando = true;
        this.promesaConsultaActiva = (async () => {
            try {
                this.stats.consultasEjecutadas += 1;
                const [estado0, estado1] = await this.leerEstadoActualDB();

                const cambio =
                        forzarEnvio ||
                        !this.ultimoEstadoAplicado ||
                        this.ultimoEstadoAplicado[0] !== estado0 ||
                        this.ultimoEstadoAplicado[1] !== estado1;

                if (!cambio) {
                    this.stats.consultasSinCambio += 1;
                    return {enviado: false, salida0: estado0, salida1: estado1};
                }

                const estadoAnterior = this.ultimoEstadoAplicado ? [...this.ultimoEstadoAplicado] : null;
                const resultadoTx = await this.serialManager.enviarComandoSalidas(estado0, estado1);

                this.ultimoEstadoAplicado = [estado0, estado1];
                this.stats.cambiosDetectados += 1;

                const evento = {
                    ...resultadoTx,
                    estadoAnterior,
                    motivo: estadoAnterior === null ? 'sincronizacion_inicial' : 'cambio_mysql'
                };

                this.emit('dispatched', evento);
                return evento;
            } catch (error) {
                this.stats.errores += 1;
                this.emit('error', error);
                return null;
            } finally {
                this.consultando = false;
                this.promesaConsultaActiva = null;
            }
        })();

        return this.promesaConsultaActiva;
    }

    /**
     * Inicia el monitoreo periodico de `salidas_digitales`.
     */
    async iniciar() {
        if (this.timer) {
            return;
        }

        if (this.autoInitSchema) {
            await this.asegurarTablaSalidas();
        }

        if (this.syncOnStart && this.serialManager.estaConectado()) {
            await this.verificarYDespachar(true);
        }

        this.timer = setInterval(() => {
            this.verificarYDespachar(false);
        }, this.pollIntervalMs);
    }

    /**
     * Detiene el temporizador de sondeo y espera cualquier consulta activa.
     */
    async detener() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }

        if (this.promesaConsultaActiva) {
            await this.promesaConsultaActiva;
        }
    }

    getEstadisticas() {
        return {
            ...this.stats,
            pollIntervalMs: this.pollIntervalMs,
            ultimoEstadoAplicado: this.ultimoEstadoAplicado ? [...this.ultimoEstadoAplicado] : null
        };
    }
}

module.exports = {
    OutputMonitor
};