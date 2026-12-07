/**
 * Consulta periodica de salidas_digitales para detectar cambios de estado
 * en las salidas digitales 0 y 1 (Tarea #13, HU-03).
 *
 * Cada ciclo lee el estado actual y:
 *   - emite 'lectura' con el estado leido (siempre);
 *   - emite 'cambio' solo si es distinto al de la lectura anterior
 *     (la primera lectura tambien cuenta como cambio).
 *
 * El siguiente ciclo se programa cuando termina la consulta anterior
 * (setTimeout encadenado, no setInterval), asi una consulta lenta nunca se
 * solapa con la siguiente. Si MySQL falla se emite 'errorConsulta' y el
 * monitor sigue intentando en el siguiente ciclo.
 *
 */

const {EventEmitter} = require('events');

class MonitorSalidas extends EventEmitter {
    /**
     * @param {Object} opciones
     * @param {() => Promise<number[]>} opciones.leerEstados Funcion que retorna [salida0, salida1].
     * @param {number} [opciones.periodoMs=200] Tiempo entre consultas.
     */
    constructor({leerEstados, periodoMs = 200}) {
        super();
        this.leerEstados = leerEstados;
        this.periodoMs = periodoMs;
        this.ultimosEstados = null;
        this.temporizador = null;
        this.activo = false;
        this.stats = {consultas: 0, cambios: 0, errores: 0};
    }

    iniciar() {
        if (this.activo) {
            return;
        }
        this.activo = true;
        this._ciclo();
    }

    async _ciclo() {
        if (!this.activo) {
            return;
        }
        try {
            const estados = await this.leerEstados();
            this.stats.consultas += 1;
            this.emit('lectura', estados);

            const cambio = this.ultimosEstados === null ||
                    estados.some((valor, canal) => valor !== this.ultimosEstados[canal]);
            if (cambio) {
                this.stats.cambios += 1;
                this.emit('cambio', {estados, anteriores: this.ultimosEstados});
                this.ultimosEstados = [...estados];
            }
        } catch (error) {
            this.stats.errores += 1;
            this.emit('errorConsulta', error);
        }
        if (this.activo) {
            this.temporizador = setTimeout(() => this._ciclo(), this.periodoMs);
        }
    }

    detener() {
        this.activo = false;
        clearTimeout(this.temporizador);
        this.temporizador = null;
    }

    getEstadisticas() {
        return {...this.stats, ultimosEstados: this.ultimosEstados};
    }
}

module.exports = {
    MonitorSalidas
};