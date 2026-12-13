/**
 * Envio de las salidas digitales 0 y 1 al microcontrolador sin envios
 * redundantes (Tareas #14 y #15, HU-03).
 *
 * Trama de comando: [0xAA, 0x01, MASCARA, 0x55] (bit0 = salida 0, bit1 = salida 1)
 */

const {
    construirMascaraSalidas,
    construirTramaMascaraLeds,
    formatearTramaHex
} = require('./commandEncoder');

function calcularMascara(estados) {
    return construirMascaraSalidas(estados[0] ? 1 : 0, estados[1] ? 1 : 0);
}

function construirComandoSalidas(mascara) {
    return construirTramaMascaraLeds(mascara);
}

class DespachadorSalidas {
    /**
     * @param {Object} opciones
     * @param {{enviarBytes: (b: Buffer) => Promise<any>, estaConectado: () => boolean}} opciones.serialManager
     */
    constructor( { serialManager }) {
        this.serialManager = serialManager;
        this.ultimaMascaraEnviada = null;
        this.mascaraPendiente = null;
        this.enviando = false;
        this.stats = {enviados: 0, redundantesOmitidos: 0, fallidos: 0};
    }

    async sincronizar(estados) {
        const mascara = calcularMascara(estados);

        if (this.enviando) {
            this.mascaraPendiente = mascara;
            return;
        }
        if (mascara === this.ultimaMascaraEnviada) {
            this.stats.redundantesOmitidos += 1;
            return;
        }
        if (!this.serialManager.estaConectado()) {
            return;
        }

        this.enviando = true;
        try {
            const trama = construirComandoSalidas(mascara);
            await this.serialManager.enviarBytes(trama);
            this.ultimaMascaraEnviada = mascara;
            this.stats.enviados += 1;
            console.log(
                    `[TX SALIDAS #${this.stats.enviados}] ${formatearTramaHex(trama)} ` +
                    `-> salida0=${estados[0] ? 1 : 0} salida1=${estados[1] ? 1 : 0}`
                    );
        } catch (error) {
            this.stats.fallidos += 1;
            console.error(
                    `[TX SALIDAS][ERROR] ${error.message}. Se reintentara en la siguiente lectura.`
                    );
        } finally {
            this.enviando = false;
        }

        if (this.mascaraPendiente !== null) {
            const pendiente = this.mascaraPendiente;
            this.mascaraPendiente = null;
            await this.sincronizar([pendiente & 0x01 ? 1 : 0, pendiente & 0x02 ? 1 : 0]);
        }
    }

    invalidar() {
        this.ultimaMascaraEnviada = null;
    }

    getEstadisticas() {
        return {...this.stats, ultimaMascaraEnviada: this.ultimaMascaraEnviada};
    }
}

module.exports = {
    DespachadorSalidas,
    calcularMascara,
    construirComandoSalidas
};
