/**
 * Emisor de prueba: reemplaza a Proteus para aislar fallas del puente virtual.
 * Tarea #4 (HU-01).
 *
 * Abre COM1 y transmite tramas validas de 12 bytes ([7A 7B DIG CH0..CH7 7C]) cada Ts ms,
 * con valores que cambian (CH0 rampa, CH1 triangulo, CH2 senoidal, CH3 fijo y D0/D1 alternando).
 * Sirve para comprobar el puente COM1 <-> COM2 SIN Proteus:
 *
 *   1) Cerrar Proteus (COM1 debe estar libre).
 *   2) Terminal 1:  node scripts/emisor-prueba.js 45 100
 *   3) Terminal 2 (justo despues):  node scripts/validar-ts.js 30 100
 *
 * Interpretacion:
 *   - validar-ts PASA con este emisor  -> el puente y la lectura de COM2 estan bien; si con
 *     Proteus falla, el origen es Proteus (COMPIM o simulacion).
 *   - validar-ts tambien falla (lotes) -> el origen es el puente virtual o la lectura de COM2.
 *
 * Uso:
 *   node scripts/emisor-prueba.js [segundos=45] [Ts_ms=100]
 * El puerto de salida se toma de SERIAL_TX_PORT (por defecto COM1).
 */

'use strict';

const path = require('path');
require('dotenv').config({path: path.resolve(__dirname, '../.env')});

const {performance} = require('perf_hooks');

/**
 * Construye la trama numero k (8 bits, 8 canales ADC = 12 bytes).
 * @param {number} k
 * @returns {Buffer}
 */
function construirTrama(k) {
    const rampa = (k * 5) % 256;
    const fase = (k * 4) % 512;
    const triangulo = fase < 256 ? fase : 511 - fase; // 0..255
    const seno = Math.round(127.5 + 127.5 * Math.sin(k / 8));
    const dig = (Math.floor(k / 20) % 2) | ((Math.floor(k / 33) % 2) << 1);
    return Buffer.from([0x7a, 0x7b, dig, rampa, triangulo, seno, 204, 0, 0, 0, 0, 0x7c]);
}

/**
 * Programa el envio de una trama cada tsMs sin acumular deriva.
 * @param {function(Buffer): void} escribir  Funcion que transmite los bytes.
 * @param {number} tsMs
 * @param {number} duracionMs
 * @returns {Promise<{enviadas: number, tsRealMs: number}>}
 */
function emitir(escribir, tsMs, duracionMs) {
    return new Promise((resolve) => {
        const inicio = performance.now();
        let k = 0;
        let detenido = false;

        const parar = () => {
            if (detenido) {
                return;
            }
            detenido = true;
            const total = performance.now() - inicio;
            resolve({enviadas: k, tsRealMs: k > 0 ? total / k : 0});
        };
        process.once('SIGINT', parar);

        function tick() {
            if (detenido) {
                return;
            }
            if (performance.now() - inicio >= duracionMs) {
                parar();
                return;
            }
            escribir(construirTrama(k));
            k += 1;
            // Objetivo absoluto: el error de un tick no se acumula en el siguiente
            const espera = inicio + k * tsMs - performance.now();
            setTimeout(tick, Math.max(0, espera));
        }

        tick();
    });
}

async function main() {
    const numeros = process.argv.slice(2).map(Number);
    const duracionS = numeros[0] > 0 ? numeros[0] : 45;
    const tsMs = numeros[1] > 0 ? numeros[1] : 100;
    const ruta = (process.env.SERIAL_TX_PORT || 'COM1').trim();
    const baudios = Number(process.env.SERIAL_BAUDRATE) || 9600;

    // Se carga aqui para que la autoprueba de este archivo no exija serialport
    const {SerialPort} = require('serialport');
    const puerto = new SerialPort({
        path: ruta, baudRate: baudios, dataBits: 8, stopBits: 1, parity: 'none', autoOpen: false
    });

    try {
        await new Promise((resolve, reject) => puerto.open((err) => (err ? reject(err) : resolve())));
    } catch (err) {
        console.error(`[ERROR] No se pudo abrir ${ruta}: ${err.message}`);
        console.error('Cierra Proteus (u otro programa que use COM1) y verifica que el par COM1 <-> COM2 este activo.');
        process.exit(1);
    }

    puerto.on('error', (err) => console.error('[SERIAL] Error:', err.message));
    console.log(`Emitiendo en ${ruta} @ ${baudios} bps: 1 trama de 12 bytes cada ${tsMs} ms durante ` +
        `${duracionS} s. Corre ahora, en otra terminal: node scripts/validar-ts.js 30 ${tsMs}`);

    const res = await emitir((trama) => puerto.write(trama), tsMs, duracionS * 1000);

    await new Promise((resolve) => puerto.drain(() => puerto.close(() => resolve())));
    console.log(`Enviadas ${res.enviadas} tramas (Ts real medio del emisor: ${res.tsRealMs.toFixed(1)} ms).`);
    process.exit(0);
}

if (require.main === module) {
    main().catch((err) => {
        console.error('[ERROR]', err);
        process.exit(1);
    });
}

module.exports = {construirTrama, emitir};
