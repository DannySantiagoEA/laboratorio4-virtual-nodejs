/**
 * Puente 1: Node.js Serial / Database Bridge (RS232 <-> MySQL)
 * - HU-01 (Tarea #3): Conexion centralizada a MySQL via config/db.js
 * - HU-02 (Tarea #7): Apertura asincrona de COM2 y parser de tramas RS232
 * - HU-02 (Tarea #8): Insercion de cada trama en canales_analogicos / canales_digitales
 * - HU-02 (Tarea #9): Reintentos ante ruido serial o caida temporal de MySQL
 * - HU-03 (Tarea #13): Consulta periodica de salidas_digitales (0 y 1)
 * - HU-03 (Tarea #15): Envio al micro solo cuando el estado en la DB cambia
 */

const {probarConexion, cerrarPool} = require('../config/db');
const {conReintentos} = require('../config/reintentos');
const {SerialManager} = require('./serialManager');
const {guardarTrama, leerEstadosSalidas} = require('./repositorioDB');
const {ColaEscritura} = require('./colaEscritura');
const {MonitorSalidas} = require('./monitorSalidas');
const {DespachadorSalidas} = require('./despachadorSalidas');

const PERIODO_CONSULTA_SALIDAS_MS = Number(process.env.OUTPUTS_POLL_MS) || 200;
const PERIODO_RESUMEN_RUIDO_MS = 5000;
const MOSTRAR_CADA_TRAMA = process.env.LOG_FRAMES !== '0';

const serialManager = new SerialManager({
    path: process.env.SERIAL_PORT || 'COM2',
    baudRate: Number(process.env.SERIAL_BAUDRATE) || 9600,
    adcBits: Number(process.env.SERIAL_ADC_BITS) || 8,
    frameAnalogChannels: Number(process.env.SERIAL_FRAME_ANALOG_CHANNELS) || 8,
    vRef: Number(process.env.SERIAL_VREF) || 5.0
});

// Tarea #9: las tramas esperan aqui si MySQL esta caido
const colaTramas = new ColaEscritura({escribir: guardarTrama});

// Tareas #13 y #15: DB -> micro
const monitorSalidas = new MonitorSalidas({
    leerEstados: leerEstadosSalidas,
    periodoMs: PERIODO_CONSULTA_SALIDAS_MS
});
const despachadorSalidas = new DespachadorSalidas({serialManager});

let cerrando = false;
let tramasRuidoDesdeResumen = 0;
let ultimoErrorMonitor = null;
let temporizadorResumenRuido = null;

/**
 * Manejador invocado por cada trama valida decodificada desde RS232.
 */
function manejarTramaValida(trama) {
    colaTramas.encolar(trama); // Tarea #8/#9: nunca bloquea ni lanza

    if (MOSTRAR_CADA_TRAMA) {
        const analogStr = trama.analogChannels
                .map((v, idx) => `CH${idx}=${v.toFixed(3)}V`)
                .join(' | ');
        const digitalStr = trama.digitalChannels
                .map((d, idx) => `D${idx}=${d}`)
                .join(' ');
        console.log(`[RX #${trama.sequence} | ${trama.timestamp}] ${analogStr} || ${digitalStr}`);
    }
}

/**
 * Cierre ordenado ante Ctrl+C (SIGINT) o detencion del proceso (SIGTERM).
 */
async function apagarOrdenadamente(senal) {
    if (cerrando) {
        return;
    }
    cerrando = true;

    console.log(`\n[BRIDGE-SERIAL] Senal ${senal} recibida. Cerrando recursos...`);
    monitorSalidas.detener();
    clearInterval(temporizadorResumenRuido);
    await serialManager.desconectar();
    const sinGuardar = await colaTramas.vaciarYDetener(3000);

    const stats = serialManager.getEstadisticasParser();
    const cola = colaTramas.getEstadisticas();
    const tx = despachadorSalidas.getEstadisticas();
    console.log(
            `[BRIDGE-SERIAL] Resumen sesion -> Tramas validas: ${stats.validFrames} | ` +
            `Tramas corruptas: ${stats.corruptFrames} | Bytes ruido descartados: ${stats.discardedBytes}`
            );
    console.log(
            `[BRIDGE-SERIAL] DB -> Guardadas: ${cola.escritos} | Sin guardar: ${sinGuardar} | ` +
            `Descartadas por cola llena: ${cola.descartadosPorCapacidad}`
            );
    console.log(
            `[BRIDGE-SERIAL] Salidas -> Comandos enviados: ${tx.enviados} | ` +
            `Envios redundantes evitados: ${tx.redundantesOmitidos} | Fallidos: ${tx.fallidos}`
            );

    await cerrarPool();
    process.exit(0);
}

async function iniciarPuenteSerial() {
    console.log('===============================================================');
    console.log('  BRIDGE 1: NODE.JS RS232 <-> MYSQL (HU-02 / HU-03)            ');
    console.log('===============================================================');

    try {
        // 1. Verificar conectividad con MySQL (Tarea #9: espera si XAMPP aun esta arrancando)
        const infoDb = await conReintentos(probarConexion, {
            intentos: 8,
            esperaInicialMs: 1000,
            etiqueta: 'conexion inicial a MySQL'
        });
        console.log(
                `[BRIDGE-SERIAL] MySQL activo en ${infoDb.host}:${infoDb.port}/${infoDb.database} (${infoDb.version})`
                );
    } catch (error) {
        console.error('[BRIDGE-SERIAL][ERROR FATAL] MySQL no disponible:', error.code || error.message);
        await cerrarPool();
        process.exit(1);
    }

    // 2. Listeners del enlace serial
    serialManager.on('open', (info) => {
        console.log(
                `[BRIDGE-SERIAL] Puerto ${info.path} abierto (${info.baudRate} bps, 8-N-1) | ` +
                `Trama esperada: ${info.frameLength} bytes (ADC ${info.adcBits} bits)`
                );
        console.log('[BRIDGE-SERIAL] Esperando tramas del microcontrolador... (Ctrl+C para detener)\n');
        // Tarea #15: el micro pudo reiniciarse; se reenvia el estado de las salidas
        despachadorSalidas.invalidar();
    });

    serialManager.on('frame', manejarTramaValida);

    // Tarea #9: el ruido se resume cada 5 s en lugar de llenar la consola
    serialManager.on('invalidFrame', () => {
        tramasRuidoDesdeResumen += 1;
    });
    temporizadorResumenRuido = setInterval(() => {
        if (tramasRuidoDesdeResumen > 0) {
            const stats = serialManager.getEstadisticasParser();
            console.warn(`[BRIDGE-SERIAL][RUIDO] ${tramasRuidoDesdeResumen} tramas corruptas en los ultimos ` +
                    `${PERIODO_RESUMEN_RUIDO_MS / 1000} s (bytes descartados en total: ${stats.discardedBytes}).`);
            tramasRuidoDesdeResumen = 0;
        }
    }, PERIODO_RESUMEN_RUIDO_MS);

    serialManager.on('error', (err) => {
        console.error('[BRIDGE-SERIAL][ERROR SERIAL]', err.message);
    });

    serialManager.on('reconnecting', ({path, esperaMs}) => {
        console.warn(`[BRIDGE-SERIAL][REINTENTO] Se intentara abrir ${path} en ${esperaMs / 1000} s...`);
    });

    serialManager.on('close', ({ path }) => {
        if (!cerrando) {
            console.warn(`[BRIDGE-SERIAL][AVISO] El puerto ${path} se cerro inesperadamente.`);
        }
    });

    // 3. Avisos de la cola de escritura (Tarea #9)
    colaTramas.on('caida', (error) => {
        console.error(`[BRIDGE-SERIAL][DB CAIDA] ${error.code || error.message}. ` +
                'Las tramas se guardan en memoria hasta que MySQL vuelva.');
    });
    colaTramas.on('recuperada', ({pendientes}) => {
        console.log(`[BRIDGE-SERIAL][DB OK] MySQL disponible de nuevo. Pendientes por guardar: ${pendientes}.`);
    });
    colaTramas.on('descartado', ({error}) => {
        console.error(`[BRIDGE-SERIAL][DB] Trama descartada por error no recuperable: ${error.code || error.message}`);
    });

    // 4. Tareas #13 y #15: consulta periodica de salidas y envio sin redundancia
    monitorSalidas.on('cambio', ({estados, anteriores}) => {
        const antes = anteriores ? `[${anteriores.join(', ')}]` : '(inicio)';
        console.log(`[SALIDAS] Cambio detectado en DB: ${antes} -> [${estados.join(', ')}]`);
    });
    monitorSalidas.on('lectura', (estados) => {
        ultimoErrorMonitor = null;
        despachadorSalidas.sincronizar(estados);
    });
    monitorSalidas.on('errorConsulta', (error) => {
        const codigo = error.code || error.message;
        if (codigo !== ultimoErrorMonitor) { // un aviso por tipo de error, no uno cada 200 ms
            console.error(`[SALIDAS][ERROR] No se pudo consultar salidas_digitales: ${codigo}. Reintentando...`);
            ultimoErrorMonitor = codigo;
        }
    });

    // 5. Abrir COM2 (Tarea #9: si no esta disponible, se sigue intentando en segundo plano)
    await serialManager.iniciar();
    monitorSalidas.iniciar();
}

process.on('SIGINT', () => apagarOrdenadamente('SIGINT'));
process.on('SIGTERM', () => apagarOrdenadamente('SIGTERM'));

// Tarea #9: una promesa rechazada sin manejar se registra en lugar de cerrar el puente
process.on('unhandledRejection', (razon) => {
    console.error('[BRIDGE-SERIAL][ERROR NO MANEJADO]', razon && razon.message ? razon.message : razon);
});

iniciarPuenteSerial();