/**
 * Validacion del Ts fijo del enlace Proteus -> COM1 <-> COM2 -> Node.js
 * Tarea #4 (HU-01).
 *
 * Abre COM2 (solo lectura, SIN MySQL), recibe tramas durante N segundos y mide:
 *   - cuantas tramas validas y corruptas llegan,
 *   - si llegan de forma CONTINUA o en LOTES (varias tramas de golpe tras una espera),
 *   - el periodo entre tramas: con llegada continua se usa el PROMEDIO (exacto aunque cada trama
 *     se detecte con unos ms de variacion); si hay pausas o lotes se usa la MEDIANA,
 *   - las PAUSAS (mas de 3 periodos sin tramas) y en que segundo ocurrieron,
 *   - la cadencia: cuantas tramas llegan en cada segundo (debe ser casi constante),
 *   - el rango de cada canal (para comprobar que potenciometros y switches responden).
 *
 * Uso (desde la raiz del repo, con Proteus abierto y simulando):
 *   node scripts/validar-ts.js                 (15 s, Ts del firmware = 100 ms)
 *   node scripts/validar-ts.js 30 100          (30 s, Ts del firmware = 100 ms)
 *   node scripts/validar-ts.js 5 100 --simulado          (autoprueba, sin puerto ni Proteus)
 *   node scripts/validar-ts.js 8 100 --simulado-falla    (autoprueba con una pausa inyectada)
 *   node scripts/validar-ts.js 8 100 --simulado-lotes    (autoprueba con entrega por lotes)
 *
 * IMPORTANTE: no correrlo a la vez que `npm run bridge:serial` ni
 * `npm run test:serial`: los tres abren el mismo puerto.
 *
 * Para separar "falla Proteus" de "falla el puente virtual" ver scripts/emisor-prueba.js.
 *
 * Codigo de salida: 0 si el Ts es estable, 1 si no (o si no llegaron tramas).
 */

'use strict';

const path = require('path');
require('dotenv').config({path: path.resolve(__dirname, '../.env')});

const {performance} = require('perf_hooks');
const {FrameParser} = require('../bridge-serial-db/frameParser');
const {SerialManager} = require('../bridge-serial-db/serialManager');

// Criterios de la validacion (se imprimen en el informe)
const MIN_TRAMAS = 20;        // muestras minimas para opinar
const FACTOR_PAUSA = 3;       // pausa = mas de 3 periodos tipicos sin tramas
const FACTOR_JUNTAS = 0.2;    // "juntas" = llegan a menos de 0.2 periodos de la anterior
const TAM_LOTE = 4;           // un lote son al menos 4 tramas juntas
const LOTES_MINIMOS = 3;      // con 3 o mas lotes se considera entrega por lotes
const TOL_CADENCIA = 0.2;     // tramas por segundo: +-20 % (minimo +-1) respecto a lo esperado

// ---------------------------------------------------------------------------
// Colector de mediciones
// ---------------------------------------------------------------------------
function crearColector() {
    return {
        tiempos: [], // performance.now() al decodificar cada trama valida
        min: [Infinity, Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity, -Infinity],
        digitales: [new Set(), new Set()]
    };
}

function registrar(colector, trama) {
    colector.tiempos.push(performance.now());
    trama.analogChannels.forEach((v, i) => {
        colector.min[i] = Math.min(colector.min[i], v);
        colector.max[i] = Math.max(colector.max[i], v);
    });
    trama.digitalChannels.forEach((d, i) => colector.digitales[i].add(d));
}

function mediana(valores) {
    if (!valores.length) {
        return 0;
    }
    const s = [...valores].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Calcula el resumen estadistico. Los periodos descartan el primero porque
 * incluye la sincronizacion inicial con la cabecera de la trama.
 */
function resumir(colector, statsParser, tsFirmwareMs) {
    const t = colector.tiempos;
    const validas = t.length;

    const periodos = [];
    for (let i = 2; i < validas; i += 1) {
        periodos.push(t[i] - t[i - 1]);
    }
    const n = periodos.length;
    const medio = n ? periodos.reduce((a, b) => a + b, 0) / n : 0;
    const mediano = mediana(periodos);
    const minimo = n ? Math.min(...periodos) : 0;
    const maximo = n ? Math.max(...periodos) : 0;
    const desviacion = n
        ? Math.sqrt(periodos.reduce((a, p) => a + (p - medio) ** 2, 0) / n)
        : 0;

    // Periodo de referencia: la mediana, salvo que sea absurda (mas de la mitad de las
    // tramas llegan juntas); en ese caso se usa el Ts del firmware.
    const refMs = mediano >= FACTOR_JUNTAS * tsFirmwareMs ? mediano : tsFirmwareMs;

    // Lotes: grupos de tramas que llegan juntas (separadas menos de 0.2 periodos)
    const grupos = [];
    let actual = null;
    for (let i = 0; i < validas; i += 1) {
        const juntaConAnterior = i > 0 && (t[i] - t[i - 1]) < FACTOR_JUNTAS * refMs;
        if (actual && juntaConAnterior) {
            actual.tam += 1;
        } else {
            actual = {inicioS: (t[i] - t[0]) / 1000, tam: 1};
            grupos.push(actual);
        }
    }
    const lotes = grupos.filter((g) => g.tam >= TAM_LOTE);
    const porLotes = lotes.length >= LOTES_MINIMOS;
    const entreLotesS = [];
    for (let i = 1; i < lotes.length; i += 1) {
        entreLotesS.push(lotes[i].inicioS - lotes[i - 1].inicioS);
    }
    const lotesInfo = {
        cantidad: lotes.length,
        tamTipico: mediana(lotes.map((l) => l.tam)),
        tamMax: lotes.length ? Math.max(...lotes.map((l) => l.tam)) : 0,
        intervaloS: mediana(entreLotesS)
    };
    // Si no se pierden tramas, cada lote trae todo lo generado desde el lote anterior
    const tasaEstimadaHz = porLotes && lotesInfo.intervaloS > 0
        ? lotesInfo.tamTipico / lotesInfo.intervaloS
        : 0;

    // Pausas: huecos largos sin tramas, con el segundo (desde la 1a trama) en que empezaron
    const pausas = [];
    periodos.forEach((p, k) => {
        if (p > FACTOR_PAUSA * refMs) {
            pausas.push({inicioS: (t[k + 1] - t[0]) / 1000, duracionMs: p});
        }
    });

    // Periodo de referencia para el ritmo y la cadencia: con llegada continua el promedio global es
    // exacto (la variacion de ~20-30 ms al detectar cada trama no lo sesga); con pausas o lotes el
    // promedio se contamina y se usa la mediana.
    const continuo = n > 0 && !porLotes && pausas.length === 0;
    const periodoRefMs = continuo ? medio : refMs;

    // Rafagas: tramas que llegan casi juntas
    const rafagas = periodos.filter((p) => p < FACTOR_JUNTAS * refMs).length;

    // Cadencia: tramas recibidas en cada ventana completa de 1 s
    const duracionRealS = validas > 1 ? (t[validas - 1] - t[0]) / 1000 : 0;
    const nVentanas = Math.floor(duracionRealS);
    const conteos = new Array(nVentanas).fill(0);
    t.forEach((x) => {
        const w = Math.floor((x - t[0]) / 1000);
        if (w < nVentanas) {
            conteos[w] += 1;
        }
    });
    const esperado = 1000 / periodoRefMs;
    const tolerancia = Math.max(1, Math.ceil(TOL_CADENCIA * esperado));
    const ventanasFuera = conteos.filter((c) => Math.abs(c - esperado) > tolerancia).length;

    const suficientes = validas >= MIN_TRAMAS;
    const sinPausas = suficientes && pausas.length === 0;
    const cadenciaOk = suficientes && nVentanas > 0 && ventanasFuera === 0;
    const sinCorruptas = statsParser.corruptFrames === 0;

    return {
        validas,
        corruptas: statsParser.corruptFrames,
        ruidoBytes: statsParser.discardedBytes,
        periodos: {n, medio, mediano, minimo, maximo, desviacion},
        continuo,
        periodoRefMs,
        frecuenciaHz: periodoRefMs > 0 ? 1000 / periodoRefMs : 0,
        // Cuanto avanza el tiempo simulado respecto al real (Proteus tipico: < 100 %)
        ritmoProteus: periodoRefMs > 0 ? tsFirmwareMs / periodoRefMs : 0,
        porLotes,
        lotes: lotesInfo,
        tasaEstimadaHz,
        pausas,
        rafagas,
        cadencia: {
            ventanas: nVentanas,
            minimo: conteos.length ? Math.min(...conteos) : 0,
            maximo: conteos.length ? Math.max(...conteos) : 0,
            esperado,
            tolerancia,
            fuera: ventanasFuera
        },
        suficientes,
        sinPausas,
        cadenciaOk,
        sinCorruptas,
        pasa: !porLotes && sinPausas && cadenciaOk && sinCorruptas
    };
}

function imprimirInforme(res, colector, config) {
    const f = (v, d = 1) => Number(v).toFixed(d);
    const p = res.periodos;
    const c = res.cadencia;
    const l = res.lotes;

    console.log('\n===================================================================');
    console.log('  INFORME: VALIDACION DEL Ts FIJO (TAREA #4 / HU-01)');
    console.log('===================================================================');
    console.log(`Origen            : ${config.origen}`);
    console.log(`Duracion          : ${config.duracionS} s | Ts del firmware: ${config.tsFirmwareMs} ms`);
    console.log(`Tramas validas    : ${res.validas}`);
    console.log(`Tramas corruptas  : ${res.corruptas} | Bytes de ruido descartados: ${res.ruidoBytes}`);

    if (p.n > 0) {
        if (res.porLotes) {
            // Con entrega por lotes la mediana, el ritmo y los periodos NO son representativos
            console.log(`ENTREGA POR LOTES : ${l.cantidad} lotes de ${TAM_LOTE}+ tramas ` +
                `(tipico ${f(l.tamTipico, 0)}, max ${l.tamMax}) cada ~${f(l.intervaloS)} s`);
            console.log(`  Las tramas NO llegan de forma continua: se acumulan y llegan de golpe.`);
            if (res.tasaEstimadaHz > 0) {
                console.log(`  Estimacion (si no se pierden tramas): ${f(res.tasaEstimadaHz, 2)} tramas/s = ` +
                    `un Ts real de ~${f(1000 / res.tasaEstimadaHz, 0)} ms ` +
                    `(Proteus al ~${f(config.tsFirmwareMs * res.tasaEstimadaHz / 10, 0)} % del tiempo real)`);
            }
            console.log(`  (la mediana, el periodo medio y el ritmo de Proteus no se informan: ` +
                `no son medibles con llegada por lotes)`);
        } else {
            if (res.continuo) {
                console.log(`Periodo entre tramas (ms): medio ${f(p.medio)} | mediana ${f(p.mediano)} | ` +
                    `min ${f(p.minimo)} | max ${f(p.maximo)} | desv. ${f(p.desviacion)}`);
            } else {
                console.log(`Periodo entre tramas (ms): tipico (mediana) ${f(p.mediano)} | medio ${f(p.medio)} | ` +
                    `min ${f(p.minimo)} | max ${f(p.maximo)} | desv. ${f(p.desviacion)}`);
            }
            console.log(`Muestreo efectivo : ${f(res.frecuenciaHz, 2)} Hz ` +
                `(segun el periodo ${res.continuo ? 'medio' : 'tipico'})`);
            console.log(`Ritmo de Proteus  : ${f(res.ritmoProteus * 100, 0)} % del tiempo real ` +
                `(${config.tsFirmwareMs} ms simulados = ${f(res.periodoRefMs, 0)} ms reales)`);
            if (res.continuo && p.mediano < p.medio * 0.95) {
                console.log('  (la mediana queda por debajo del medio por la variacion de ~20-30 ms al ' +
                    'detectar cada trama; el ritmo y la cadencia usan el periodo medio)');
            }
            if (res.ritmoProteus < 0.5) {
                console.log('  [AVISO] Proteus va a menos de la mitad del tiempo real: cierra otras ' +
                    'aplicaciones o simplifica el esquema.');
            } else if (res.ritmoProteus > 1.1) {
                console.log('  [AVISO] El periodo tipico es menor que el Ts del firmware: revisa que ' +
                    'el Ts configurado en el micro sea el que indicaste.');
            }
        }
        if (c.ventanas > 0) {
            console.log(`Cadencia          : tramas por segundo min ${c.minimo} | max ${c.maximo} | ` +
                `esperado ~${f(c.esperado, 1)} (+-${c.tolerancia}) en ${c.ventanas} ventanas de 1 s`);
        }
        if (!res.porLotes) {
            console.log(`Pausas (> ${FACTOR_PAUSA} periodos sin tramas): ${res.pausas.length}`);
            res.pausas.slice(0, 5).forEach((x) => {
                console.log(`  - desde t = ${f(x.inicioS)} s: ${f(x.duracionMs / 1000, 2)} s sin tramas`);
            });
            if (res.pausas.length > 5) {
                console.log(`  ... y ${res.pausas.length - 5} mas`);
            }
            console.log(`Tramas casi simultaneas: ${res.rafagas}`);
        }
    }

    const nombresCanal = ['CH0', 'CH1', 'CH2', 'CH3'];
    if (res.validas > 0) {
        console.log('Rango de canales  :');
        nombresCanal.forEach((nombre, i) => {
            console.log(`  ${nombre}: ${f(colector.min[i], 3)} V .. ${f(colector.max[i], 3)} V`);
        });
        colector.digitales.forEach((valores, i) => {
            console.log(`  D${i} : valores vistos {${[...valores].sort().join(', ')}}`);
        });
        const inmoviles = colector.min.every((m, i) => m === colector.max[i]) &&
            colector.digitales.every((v) => v.size === 1);
        if (inmoviles) {
            console.log('  (aviso: ningun canal cambio durante la medicion; si quieres comprobar ' +
                'que responden, mueve los potenciometros y switches en otra corrida)');
        }
    }

    console.log('-------------------------------------------------------------------');
    if (res.validas === 0) {
        console.log('[FALLA] No llego ninguna trama valida. Revisa, en este orden:');
        console.log('  1. Proteus esta SIMULANDO (boton Play) y el firmware esta cargado.');
        console.log('  2. El COMPIM esta en COM1, 9600 baudios, 8-N-1.');
        console.log('  3. TXD del micro -> TXD del COMPIM y RXD del micro <- RXD del COMPIM (sin cruzar).');
        console.log('  4. En HHD Free Virtual Serial Ports el par COM1 <-> COM2 esta activo.');
        console.log('  5. Ningun otro programa (bridge:serial, test:serial) tiene abierto COM2.');
    } else if (!res.suficientes) {
        console.log(`[FALLA] Solo ${res.validas} tramas (minimo ${MIN_TRAMAS}). Aumenta la duracion: ` +
            'node scripts/validar-ts.js 30 100');
    } else {
        console.log(`[${res.porLotes ? 'FALLA' : 'PASA '}] Llegada continua (no por lotes)`);
        if (!res.porLotes) {
            console.log(`[${res.sinPausas ? 'PASA ' : 'FALLA'}] Sin pausas (ningun hueco de mas de ` +
                `${FACTOR_PAUSA} periodos)`);
        }
        console.log(`[${res.cadenciaOk ? 'PASA ' : 'FALLA'}] Cadencia estable: cada segundo llegan ` +
            `~${f(c.esperado, 1)} tramas (+-${c.tolerancia})` +
            (res.cadenciaOk ? '' : ` -> ${c.fuera} de ${c.ventanas} ventanas fuera de rango`));
        console.log(`[${res.sinCorruptas ? 'PASA ' : 'FALLA'}] Sin tramas corruptas`);

        if (res.porLotes) {
            console.log('\nQue significa: las tramas se generan a ritmo constante, pero algo de la cadena las');
            console.log('retiene y las entrega de golpe. Para saber QUIEN las retiene, repite la prueba SIN');
            console.log('Proteus, con el emisor de Node:');
            console.log('  1) Cierra Proteus (libera COM1).');
            console.log('  2) Terminal 1:  node scripts/emisor-prueba.js 45 100');
            console.log('  3) Terminal 2, justo despues:  node scripts/validar-ts.js 30 100');
            console.log('Si ahora llegan continuas -> las retiene Proteus (COMPIM o la simulacion).');
            console.log('Si siguen llegando en lotes -> las retiene el puente virtual o la lectura de COM2.');
        } else if (!res.sinPausas) {
            console.log('\nQue mirar si hay pausas: la simulacion de Proteus se congela un rato y luego');
            console.log('"se pone al dia" (rafaga). Anota el segundo en que ocurre y que hacias en ese');
            console.log('momento (ventana de Proteus minimizada o en segundo plano, otro programa pesado,');
            console.log('clic en Proteus). Repite la medicion sin tocar nada y compara; si la pausa aparece');
            console.log('siempre en el mismo segundo, el origen es la simulacion o el puente, no el script.');
        }
    }
    console.log(res.pasa ? '\nRESULTADO: Ts FIJO VALIDADO' : '\nRESULTADO: NO VALIDADO');
}

// ---------------------------------------------------------------------------
// Fuente simulada (autoprueba del script; no usa puerto serial)
// ---------------------------------------------------------------------------
const LOTE_SIMULADO_MS = 1500; // en la autoprueba "lotes" se entrega cada 1.5 s (en la vida real ~5 s)

function iniciarSimulacion(parser, tsMs, duracionMs, modo) {
    const inicio = Date.now();
    let k = 0;
    let temporizador = null;
    let vaciador = null;
    let pendientes = [];

    function construir() {
        const seno = (fase) => Math.round(127.5 + 127.5 * Math.sin(k / 6 + fase));
        const trama = Buffer.from([
            0x7a, 0x7b,
            (Math.floor(k / 10) % 2) | ((Math.floor(k / 17) % 2) << 1),
            seno(0), seno(1), seno(2), seno(3), 0, 0, 0, 0,
            0x7c
        ]);
        k += 1;
        return trama;
    }

    function enviar(partir = true) {
        const trama = construir();
        if (partir) {
            // La trama llega partida en dos bloques, como en un puerto real
            parser.push(trama.subarray(0, 5));
            setTimeout(() => parser.push(trama.subarray(5)), 2);
        } else {
            parser.push(trama);
        }
    }

    function siguiente() {
        if (Date.now() - inicio >= duracionMs) {
            return;
        }
        if (modo === 'falla' && k === 20) {
            // Pausa de 2.5 s y luego una rafaga que "pone al dia" las tramas atrasadas
            temporizador = setTimeout(() => {
                for (let j = 0; j < 25; j += 1) {
                    enviar(false); // rafaga: tramas completas, una tras otra
                }
                siguiente();
            }, 2500);
            k += 1; // evita repetir la falla
            return;
        }
        if (modo === 'lotes') {
            pendientes.push(construir()); // se acumula y se entrega de golpe mas abajo
        } else {
            enviar();
        }
        const jitter = (Math.random() - 0.5) * 6; // +-3 ms
        temporizador = setTimeout(siguiente, tsMs + jitter);
    }

    if (modo === 'lotes') {
        vaciador = setInterval(() => {
            if (pendientes.length) {
                parser.push(Buffer.concat(pendientes));
                pendientes = [];
            }
        }, LOTE_SIMULADO_MS);
    }

    siguiente();
    return () => {
        clearTimeout(temporizador);
        clearInterval(vaciador);
    };
}

// ---------------------------------------------------------------------------
// Programa principal
// ---------------------------------------------------------------------------
async function main() {
    const args = process.argv.slice(2);
    let modoSimulado = null;
    if (args.includes('--simulado-lotes')) {
        modoSimulado = 'lotes';
    } else if (args.includes('--simulado-falla')) {
        modoSimulado = 'falla';
    } else if (args.includes('--simulado')) {
        modoSimulado = 'normal';
    }
    const numeros = args.filter((a) => !a.startsWith('--')).map(Number);
    const duracionS = numeros[0] > 0 ? numeros[0] : 15;
    const tsFirmwareMs = numeros[1] > 0 ? numeros[1] : 100;

    const colector = crearColector();
    let detener = () => {};
    let statsParser = () => ({corruptFrames: 0, discardedBytes: 0});
    let cerrar = async () => {};
    let origen;

    if (modoSimulado) {
        const nota = {normal: '', falla: ' con pausa inyectada', lotes: ' con entrega por lotes'};
        origen = 'SIMULADO (sin puerto serial; prueba del propio script)' + nota[modoSimulado];
        const parser = new FrameParser({adcBits: 8, frameAnalogChannels: 8, vRef: 5.0});
        parser.on('frame', (t) => registrar(colector, t));
        statsParser = () => parser.getStats();
        detener = iniciarSimulacion(parser, tsFirmwareMs, duracionS * 1000, modoSimulado);
    } else {
        const manager = new SerialManager({
            path: process.env.SERIAL_PORT || 'COM2',
            baudRate: Number(process.env.SERIAL_BAUDRATE) || 9600,
            adcBits: Number(process.env.SERIAL_ADC_BITS) || 8,
            frameAnalogChannels: Number(process.env.SERIAL_FRAME_ANALOG_CHANNELS) || 8,
            vRef: Number(process.env.SERIAL_VREF) || 5.0
        });
        origen = `${manager.portPath} @ ${manager.baudRate} bps (8-N-1)`;
        manager.on('frame', (t) => registrar(colector, t));
        manager.on('error', (err) => console.error('[SERIAL] Error:', err.message));
        statsParser = () => manager.getEstadisticasParser();
        cerrar = () => manager.desconectar();

        try {
            await manager.conectar();
        } catch (err) {
            console.error(`\n[ERROR] ${err.message}`);
            process.exit(1);
        }
    }

    console.log(`Midiendo ${duracionS} s en ${origen} ... (Ctrl+C para terminar antes)`);

    let avisado = false;
    const vigilante = setInterval(() => {
        if (!avisado && colector.tiempos.length === 0) {
            avisado = true;
            console.log('  ... 5 s sin tramas: revisa que Proteus este simulando y el COMPIM en COM1.');
        }
    }, 5000);

    await new Promise((resolve) => {
        const fin = setTimeout(resolve, duracionS * 1000 + (modoSimulado ? 200 : 0));
        process.once('SIGINT', () => {
            clearTimeout(fin);
            resolve();
        });
    });

    clearInterval(vigilante);
    detener();
    await cerrar();

    const resumen = resumir(colector, statsParser(), tsFirmwareMs);
    imprimirInforme(resumen, colector, {origen, duracionS, tsFirmwareMs});
    process.exit(resumen.pasa ? 0 : 1);
}

if (require.main === module) {
    main().catch((err) => {
        console.error('[ERROR]', err);
        process.exit(1);
    });
}

module.exports = {crearColector, registrar, resumir, imprimirInforme};
