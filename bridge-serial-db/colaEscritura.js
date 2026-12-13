/**
 * Cola asincrona en memoria para amortiguar caidas temporales de MySQL (Tarea #9).
 *   - Nunca bloquea la recepcion serial RS232 ni lanza excepciones no capturadas.
 *   - Si MySQL cae con un error transitorio, retiene las tramas en memoria (con tope
 *     de capacidad para evitar fugas de RAM) y reintenta con espera exponencial.
 *   - Si ocurre un error no recuperable (ej. trama invalida), descarta esa trama y sigue.
 */

const {EventEmitter} = require('events');
const {esErrorTransitorio, esperar} = require('../config/reintentos');

class ColaEscritura extends EventEmitter {
    /**
     * @param {Object} opciones
     * @param {(item: any) => Promise<void>} opciones.escribir Funcion asincrona de persistencia.
     * @param {number} [opciones.capacidadMaxima=500] Tope de tramas en memoria si MySQL cae.
     * @param {number} [opciones.esperaInicialMs=500] Espera inicial tras caida de DB.
     * @param {number} [opciones.esperaMaximaMs=5000] Espera maxima entre reintentos de reconexion.
     */
    constructor( {
    escribir,
            capacidadMaxima = 500,
            esperaInicialMs = 500,
            esperaMaximaMs = 5000
    }) {
        super();

        if (typeof escribir !== 'function') {
            throw new TypeError('ColaEscritura requiere una funcion "escribir".');
        }

        this.escribir = escribir;
        this.capacidadMaxima = Math.max(1, Number(capacidadMaxima) || 500);
        this.esperaInicialMs = Math.max(50, Number(esperaInicialMs) || 500);
        this.esperaMaximaMs = Math.max(this.esperaInicialMs, Number(esperaMaximaMs) || 5000);

        this.pendientes = [];
        this.procesando = false;
        this.deteniendo = false;
        this.enCaida = false;
        this.esperaActualMs = this.esperaInicialMs;
        this.promesaProceso = null;

        this.stats = {
            encolados: 0,
            escritos: 0,
            descartadosPorCapacidad: 0,
            descartadosPorError: 0
        };
    }

    /**
     * Encola una trama para escritura asincrona en MySQL.
     */
    encolar(item) {
        if (this.deteniendo) {
            return false;
        }

        if (this.pendientes.length >= this.capacidadMaxima) {
            this.pendientes.shift(); // Descartar la trama mas antigua para conservar datos frescos
            this.stats.descartadosPorCapacidad += 1;
        }

        this.pendientes.push(item);
        this.stats.encolados += 1;

        if (!this.procesando) {
            this.promesaProceso = this._procesarBucle();
        }
        return true;
    }

    async _procesarBucle() {
        this.procesando = true;
        try {
            while (this.pendientes.length > 0) {
                const item = this.pendientes[0];
                try {
                    await this.escribir(item);
                    this.pendientes.shift();
                    this.stats.escritos += 1;

                    if (this.enCaida) {
                        this.enCaida = false;
                        this.esperaActualMs = this.esperaInicialMs;
                        this.emit('recuperada', {pendientes: this.pendientes.length});
                    }

                    this.emit('escrito', {item, totalEscritos: this.stats.escritos});
                } catch (error) {
                    if (esErrorTransitorio(error)) {
                        if (!this.enCaida) {
                            this.enCaida = true;
                            this.emit('caida', error);
                        }
                        if (this.deteniendo) {
                            break;
                        }
                        await esperar(this.esperaActualMs);
                        this.esperaActualMs = Math.min(this.esperaMaximaMs, this.esperaActualMs * 2);
                    } else {
                        // Error no recuperable (ej. datos invalidos o restriccion CHECK): descartar y continuar
                        this.pendientes.shift();
                        this.stats.descartadosPorError += 1;
                        this.emit('descartado', {item, error});
                    }
                }
            }
        } finally {
            this.procesando = false;
            this.promesaProceso = null;
        }
    }

    /**
     * Impide encolar nuevas tramas y espera hasta `timeoutMs` para vaciar las pendientes.
     *
     * @param {number} [timeoutMs=3000]
     * @returns {Promise<number>} Cantidad de tramas que quedaron sin guardar
     */
    async vaciarYDetener(timeoutMs = 3000) {
        this.deteniendo = true;
        if (this.promesaProceso) {
            await Promise.race([this.promesaProceso, esperar(timeoutMs)]);
        }
        return this.pendientes.length;
    }

    getEstadisticas() {
        return {
            ...this.stats,
            pendientes: this.pendientes.length,
            enCaida: this.enCaida
        };
    }
}

module.exports = {
    ColaEscritura
};
