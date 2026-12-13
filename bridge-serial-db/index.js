/**
 * Puente 1: Node.js Serial / Database Bridge (RS232 <-> MySQL) - Version Unificada Sprint 1
 * - HU-01 (Tarea #3): Conexion centralizada a MySQL via config/db.js
 * - HU-02 (Tarea #7): Apertura asincrona de COM2 y parser de tramas RS232
 * - HU-02 (Tarea #8): Insercion periodica en canales_analogicos y canales_digitales
 * - HU-02 (Tarea #9): Reintentos exponenciales, cola en memoria y reconexion serial
 * - HU-03 (Tareas #13, #14 y #15): Consulta de salidas_digitales y envio sin redundancia
 */

const {probarConexion, cerrarPool} = require('../config/db');
const {conReintentos} = require('../config/reintentos');
const {SerialManager} = require('./serialManager');
const {guardarTrama, leerEstadosSalidas} = require('./repositorioDB');
const {ColaEscritura} = require('./colaEscritura');
const {MonitorSalidas} = require('./monitorSalidas');
const {DespachadorSalidas} = require('./despachadorSalidas');

const PERIODO_INSERCION_MS = Number(process.env.DB_INSERT_INTERVAL_MS) || 200;
const PERIODO_CONSULTA_SALIDAS_MS =
        Number(process.env.DB_OUTPUT_POLL_INTERVAL_MS || process.env.OUTPUTS_POLL_MS) || 200;
const PERIODO_RESUMEN_RUIDO_MS = 5000;
const MOSTRAR_CADA_TRAMA = process.env.LOG_FRAMES !== '0';

const serialManager = new SerialManager({
    path: process.env.SERIAL_PORT || 'COM2',
    baudRate: Number(process.env.SERIAL_BAUDRATE) || 9600,
    adcBits: Number(process.env.SERIAL_ADC_BITS) || 8,
    frameAnalogChannels: Number(process.env.SERIAL_FRAME_ANALOG_CHANNELS) || 8,
    vRef: Number(process.env.SERIAL_VREF) || 5.0
});

// Tarea #9: las tramas esperan en memoria si MySQL cae temporalmente
const colaTramas = new ColaEscritura({escribir: guardarTrama});

// Tareas #13, #14 y #15: MySQL -> RS232 sin envios redundantes
const monitorSalidas = new MonitorSalidas({
    leerEstados: leerEstadosSalidas,
    periodoMs: PERIODO_CONSULTA_SALIDAS_MS
});
const despachadorSalidas = new DespachadorSalidas({serialManager});

let cerrando = false;
let tramasRuidoDesdeResumen = 0;
let ultimoErrorMonitor = null;
let temporizadorResumenRuido = null;
let temporizadorInsercion = null;

// Control de periodo de insercion (Tarea #8) para no saturar MySQL con rafagas de Proteus
let ultimaTramaPendiente = null;
let tieneNuevaTrama = false;
let tramasOmitidasPorPeriodo = 0;

function manejarTramaValida(trama) {
    if (PERIODO_INSERCION_MS <= 0) {
        colaTramas.encolar(trama);
        return;
    }

    if (tieneNuevaTrama) {
        tramasOmitidasPorPeriodo += 1;
    }
    ultimaTramaPendiente = trama;
    tieneNuevaTrama = true;
}

function despacharMuestraPeriodica() {
    if (!tieneNuevaTrama || !ultimaTramaPendiente) {
        return;
    }
    const trama = ultimaTramaPendiente;
    tieneNuevaTrama = false;
    colaTramas.encolar(trama);
}

async function apagarOrdenadamente(senal) {
    if (cerrando) {
        return;
    }
    cerrando = true;

    console.log(`\n[BRIDGE-SERIAL] Senal ${senal} recibida. Cerrando recursos...`);
    monitorSalidas.detener();
    clearInterval(temporizadorResumenRuido);
    clearInterval(temporizadorInsercion);

    // Encolar la ultima muestra capturada antes de desconectar
    despacharMuestraPeriodica();

    await serialManager.desconectar();
    const sinGuardar = await colaTramas.vaciarYDetener(3000);

    const stats = serialManager.getEstadisticasParser();
    const cola = colaTramas.getEstadisticas();
    const tx = despachadorSalidas.getEstadisticas();

    console.log(
            `[BRIDGE-SERIAL] Resumen RS232 RX -> Validas: ${stats.validFrames} | ` +
            `Corruptas: ${stats.corruptFrames} | Ruido descartado: ${stats.discardedBytes} B`
            );
    console.log(
            `[BRIDGE-SERIAL] Resumen MySQL RX -> Ciclos guardados: ${cola.escritos} ` +
            `(Analogicas: ${cola.escritos * 4} filas, Digitales: ${cola.escritos * 2} filas) | ` +
            `Omitidas por periodo: ${tramasOmitidasPorPeriodo} | Sin guardar: ${sinGuardar} | ` +
            `Descartadas por cola llena: ${cola.descartadosPorCapacidad}`
            );
    console.log(
            `[BRIDGE-SERIAL] Resumen RS232 TX -> Comandos enviados: ${tx.enviados} | ` +
            `Redundantes evitados: ${tx.redundantesOmitidos} | Fallidos: ${tx.fallidos}`
            );

    await cerrarPool();
    process.exit(0);
}

async function iniciarPuenteSerial() {
    console.log('===================================================================');
    console.log('  BRIDGE 1: NODE.JS RS232 <-> MYSQL (INTEGRACION SPRINT 1)         ');
    console.log('===================================================================');

    try {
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

    // Listeners del enlace serial
    serialManager.on('open', (info) => {
        console.log(
                `[BRIDGE-SERIAL] Puerto ${info.path} abierto (${info.baudRate} bps, 8-N-1) | ` +
                `Trama RX: ${info.frameLength} B | Periodo DB: ${PERIODO_INSERCION_MS} ms`
                );
        console.log('[BRIDGE-SERIAL] Puente bidireccional operativo... (Ctrl+C para detener)\n');
        despachadorSalidas.invalidar();
    });

    serialManager.on('frame', manejarTramaValida);

    serialManager.on('invalidFrame', () => {
        tramasRuidoDesdeResumen += 1;
    });

    temporizadorResumenRuido = setInterval(() => {
        if (tramasRuidoDesdeResumen > 0) {
            const stats = serialManager.getEstadisticasParser();
            console.warn(
                    `[BRIDGE-SERIAL][RUIDO] ${tramasRuidoDesdeResumen} tramas corruptas en los ultimos ` +
                    `${PERIODO_RESUMEN_RUIDO_MS / 1000} s (bytes descartados total: ${stats.discardedBytes}).`
                    );
            tramasRuidoDesdeResumen = 0;
        }
    }, PERIODO_RESUMEN_RUIDO_MS);

    serialManager.on('error', (err) => {
        console.error('[BRIDGE-SERIAL][ERROR SERIAL]', err.message);
    });

    serialManager.on('reconnecting', ({ path, esperaMs }) => {
        console.warn(`[BRIDGE-SERIAL][REINTENTO] Se intentara abrir ${path} en ${esperaMs / 1000} s...`);
    });

    serialManager.on('close', ({ path }) => {
        if (!cerrando) {
            console.warn(`[BRIDGE-SERIAL][AVISO] El puerto ${path} se cerro inesperadamente.`);
    }
    });

    // Eventos de la cola de escritura en MySQL
    colaTramas.on('escrito', ({ item, totalEscritos }) => {
        if (MOSTRAR_CADA_TRAMA) {
            const analogStr = item.analogChannels
                    .map((v, idx) => `CH${idx}=${v.toFixed(3)}V`)
                    .join(' | ');
            const digitalStr = item.digitalChannels.map((d, idx) => `D${idx}=${d}`).join(' ');
            console.log(
                    `[DB OK #${totalEscritos} | ${item.timestamp}] ${analogStr} || ${digitalStr} (+6 filas)`
                    );
    }
    });

    colaTramas.on('caida', (error) => {
        console.error(
                `[BRIDGE-SERIAL][DB CAIDA] ${error.code || error.message}. ` +
                'Las tramas se retienen en memoria hasta que MySQL vuelva.'
                );
    });

    colaTramas.on('recuperada', ({ pendientes }) => {
        console.log(
                `[BRIDGE-SERIAL][DB OK] MySQL disponible de nuevo. Pendientes por guardar: ${pendientes}.`
                );
    });

    colaTramas.on('descartado', ({ error }) => {
        console.error(
                `[BRIDGE-SERIAL][DB] Trama descartada por error no recuperable: ${error.code || error.message}`
                );
    });

    // Eventos del monitor y despachador de salidas digitales (Tareas #13, #14 y #15)
    monitorSalidas.on('cambio', ({ estados, anteriores }) => {
        const antes = anteriores ? `[${anteriores.join(', ')}]` : '(inicio)';
        console.log(`[SALIDAS] Cambio detectado en DB: ${antes} -> [${estados.join(', ')}]`);
    });

    monitorSalidas.on('lectura', (estados) => {
        ultimoErrorMonitor = null;
        despachadorSalidas.sincronizar(estados);
    });

    monitorSalidas.on('errorConsulta', (error) => {
        const codigo = error.code || error.message;
        if (codigo !== ultimoErrorMonitor) {
            console.error(
                    `[SALIDAS][ERROR] No se pudo consultar salidas_digitales: ${codigo}. Reintentando...`
                    );
            ultimoErrorMonitor = codigo;
        }
    });

    // Iniciar muestreo periodico a DB, apertura serial con reconexion y monitor de salidas
    if (PERIODO_INSERCION_MS > 0) {
        temporizadorInsercion = setInterval(despacharMuestraPeriodica, PERIODO_INSERCION_MS);
    }

    await serialManager.iniciar();
    monitorSalidas.iniciar();
}

process.on('SIGINT', () => apagarOrdenadamente('SIGINT'));
process.on('SIGTERM', () => apagarOrdenadamente('SIGTERM'));

process.on('unhandledRejection', (razon) => {
    console.error(
            '[BRIDGE-SERIAL][ERROR NO MANEJADO]',
            razon && razon.message ? razon.message : razon
            );
});

iniciarPuenteSerial();
