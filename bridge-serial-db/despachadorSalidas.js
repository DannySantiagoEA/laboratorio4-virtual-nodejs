/**
 * Envio de las salidas digitales 0 y 1 al microcontrolador sin envios
 * redundantes (Tarea #15, HU-03).
 *
 * Trama de comando (la misma de los Labs 2 y 3):
 *     [0xAA, 0x01, MASCARA, 0x55]    bit0 = salida 0, bit1 = salida 1
 *
 * Reglas de sincronizacion:
 *   1. Solo se escribe en el puerto si la mascara es distinta a la ultima
 *      que se envio CON EXITO. Si el estado en la DB no cambio, no sale nada.
 *   2. Nunca hay dos escrituras al tiempo: si llega un estado nuevo mientras
 *      se envia otro, se guarda como pendiente y se envia al terminar (si
 *      llegan varios, solo el ultimo).
 *   3. Si la escritura falla, la mascara no se marca como enviada; en la
 *      siguiente lectura de la DB se vuelve a intentar.
 *   4. invalidar() olvida lo enviado (por ejemplo, al reabrir el puerto o
 *      reiniciar Proteus) para que el siguiente estado se envie aunque sea igual.
 */

const CMD_INICIO = 0xaa;
const CMD_TIPO_LEDS = 0x01;
const CMD_FIN = 0x55;

/**
 * Convierte [salida0, salida1] en la mascara de bits del comando.
 *
 * @param {number[]} estados
 * @returns {number}
 */
function calcularMascara(estados) {
    return (estados[0] ? 0x01 : 0) | (estados[1] ? 0x02 : 0);
}

/**
 * Arma la trama [0xAA, 0x01, MASCARA, 0x55].
 *
 * @param {number} mascara
 * @returns {Buffer}
 */
function construirComandoSalidas(mascara) {
    return Buffer.from([CMD_INICIO, CMD_TIPO_LEDS, mascara & 0x0f, CMD_FIN]);
}

class DespachadorSalidas {
    /**
     * @param {Object} opciones
     * @param {{enviarBytes: (b: Buffer) => Promise<void>, estaConectado: () => boolean}} opciones.serialManager
     */
    constructor({serialManager}) {
        this.serialManager = serialManager;
        this.ultimaMascaraEnviada = null; // null = aun no se ha enviado nada
        this.mascaraPendiente = null;
        this.enviando = false;
        this.stats = {enviados: 0, redundantesOmitidos: 0, fallidos: 0};
    }

    /**
     * Recibe el estado leido de la DB y lo envia solo si hace falta.
     * Nunca lanza excepciones.
     *
     * @param {number[]} estados [salida0, salida1]
     * @returns {Promise<void>}
     */
    async sincronizar(estados) {
        const mascara = calcularMascara(estados);

        if (this.enviando) {
            this.mascaraPendiente = mascara; // se envia al terminar el envio actual
            return;
        }
        if (mascara === this.ultimaMascaraEnviada) {
            this.stats.redundantesOmitidos += 1;
            return;
        }
        if (!this.serialManager.estaConectado()) {
            return; // se reintenta en la siguiente lectura
        }

        this.enviando = true;
        try {
            await this.serialManager.enviarBytes(construirComandoSalidas(mascara));
            this.ultimaMascaraEnviada = mascara;
            this.stats.enviados += 1;
            console.log(`[TX SALIDAS] AA 01 ${mascara.toString(16).padStart(2, '0').toUpperCase()} 55 ` +
                    `-> salida0=${estados[0]} salida1=${estados[1]}`);
        } catch (error) {
            this.stats.fallidos += 1;
            console.error(`[TX SALIDAS][ERROR] ${error.message}. Se reintentara en la siguiente lectura.`);
        } finally {
            this.enviando = false;
        }

        if (this.mascaraPendiente !== null) {
            const pendiente = this.mascaraPendiente;
            this.mascaraPendiente = null;
            await this.sincronizar([pendiente & 0x01 ? 1 : 0, pendiente & 0x02 ? 1 : 0]);
        }
    }

    /**
     * Olvida la ultima mascara enviada para forzar el reenvio.
     */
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