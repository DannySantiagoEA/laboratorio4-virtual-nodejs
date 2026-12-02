/**
 * Script de verificacion integral de la Tarea #3 (HU-01).
 * Comprueba: MySQL (mysql2), puertos COM (serialport) y WebSockets (ws).
 */

const {SerialPort} = require('serialport');
const {WebSocketServer} = require('ws');
const {probarConexion, cerrarPool, dbConfig} = require('../config/db');

async function ejecutarDiagnostico() {
    console.log('===============================================================');
    console.log('  DIAGNOSTICO TAREA #3 (HU-01): ENTORNO NODE.JS + MYSQL + COM  ');
    console.log('===============================================================\n');

    let todoOk = true;

    // 1. Verificar conexion a MySQL
    console.log('[1/3] Probando conexion a MySQL via config/db.js...');
    try {
        const info = await probarConexion();
        console.log(`  [OK] Conectado a MySQL ${info.version}`);
        console.log(`  [OK] Destino: ${info.user}@${info.host}:${info.port}/${info.database}`);
        console.log(`  [OK] Hora servidor DB: ${info.horaServidor}`);
        console.log(
                `  [OK] Tablas encontradas (${info.tablas.length}): ${
                info.tablas.length > 0 ? info.tablas.join(', ') : '(ninguna aun; pendiente script SQL Tarea #1)'
                }`
                );
    } catch (error) {
        todoOk = false;
        console.error(`  [ERROR] Fallo la conexion a MySQL: ${error.code || error.message}`);
        if (error.code === 'ECONNREFUSED') {
            console.error('          -> Verifica que MySQL este encendido (en verde) en XAMPP Control Panel.');
        } else if (error.code === 'ER_BAD_DB_ERROR') {
            console.error(`          -> La base de datos "${dbConfig.database}" no existe aun. Creala en phpMyAdmin.`);
        } else if (error.code === 'ER_ACCESS_DENIED_ERROR') {
            console.error('          -> Revisa DB_USER y DB_PASSWORD en tu archivo .env.');
        }
    }

    // 2. Verificar libreria serialport y listar puertos disponibles
    console.log('\n[2/3] Verificando libreria serialport y escaneando puertos COM...');
    try {
        const puertos = await SerialPort.list();
        console.log('  [OK] Libreria serialport cargada correctamente.');
        if (puertos.length === 0) {
            console.log('  [AVISO] No se detectaron puertos seriales activos.');
            console.log('          -> Enciende el puente COM1 <-> COM2 en HHD Free Virtual Serial Ports.');
        } else {
            console.log(`  [OK] Puertos seriales detectados (${puertos.length}):`);
            puertos.forEach((p) => {
                const desc = p.friendlyName || p.manufacturer || 'Puerto serial virtual/fisico';
                console.log(`       - ${p.path} (${desc})`);
            });
        }
    } catch (error) {
        todoOk = false;
        console.error(`  [ERROR] No se pudieron listar los puertos seriales: ${error.message}`);
    }

    // 3. Verificar libreria ws (WebSockets)
    console.log('\n[3/3] Verificando modulo ws (WebSockets)...');
    try {
        if (typeof WebSocketServer === 'function') {
            console.log('  [OK] Modulo ws (WebSocketServer) disponible y listo para HU-04.');
        } else {
            throw new Error('WebSocketServer no es un constructor valido.');
        }
    } catch (error) {
        todoOk = false;
        console.error(`  [ERROR] Fallo al cargar libreria ws: ${error.message}`);
    }

    await cerrarPool();

    console.log('\n===============================================================');
    if (todoOk) {
        console.log('  RESULTADO: [OK] TAREA #3 VERIFICADA EXITOSAMENTE');
    } else {
        console.log('  RESULTADO: [ATENCION] Revisa los mensajes [ERROR] anteriores');
    }
    console.log('===============================================================');
    process.exit(todoOk ? 0 : 1);
}

ejecutarDiagnostico();