/**
 * Modulo centralizado de conexion a MySQL para el Laboratorio Virtual (Lab 4).
 * - HU-01 (Tarea #3): Pool de conexiones compartido (mysql2/promise).
 * - HU-02 (Tarea #9): Consultas y transacciones con reintentos exponenciales
 *                     ante caidas temporales o bloqueos de MySQL.
 */

const path = require('path');
const mysql = require('mysql2/promise');
const {conReintentos} = require('./reintentos');

// Carga siempre el archivo .env ubicado en la raiz del proyecto
require('dotenv').config({path: path.resolve(__dirname, '../.env')});

const dbConfig = {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'lab4_virtual_db',
    waitForConnections: true,
    connectionLimit: Number(process.env.DB_CONNECTION_LIMIT) || 10,
    queueLimit: 0,
    dateStrings: true,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000
};

const pool = mysql.createPool(dbConfig);

async function query(sql, params = []) {
    const [rows] = await pool.execute(sql, params);
    return rows;
}

/**
 * Ejecuta una consulta SQL parametrizada reintentando automaticamente
 * si ocurre un fallo transitorio de conexion o deadlock.
 */
async function queryConReintento(sql, params = [], opcionesReintento = {}) {
    return conReintentos(() => query(sql, params), {
        etiqueta: 'consulta MySQL',
        ...opcionesReintento
    });
}

/**
 * Ejecuta un bloque transaccional (BEGIN -> trabajo(conexion) -> COMMIT / ROLLBACK)
 * con reintentos automaticos ante errores transitorios de MySQL (Tarea #9).
 *
 * @template T
 * @param {(conexion: import('mysql2/promise').PoolConnection) => Promise<T>} trabajo
 * @param {Object} [opcionesReintento]
 * @returns {Promise<T>}
 */
async function transaccionConReintento(trabajo, opcionesReintento = {}) {
    return conReintentos(
            async () => {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const resultado = await trabajo(connection);
            await connection.commit();
            return resultado;
        } catch (error) {
            try {
                await connection.rollback();
            } catch (_rollbackErr) {
                // Ignorar error secundario si la conexion ya se cerro
            }
            throw error;
        } finally {
            connection.release();
        }
    },
            {
                etiqueta: 'transaccion MySQL',
                ...opcionesReintento
            }
    );
}

async function probarConexion() {
    let connection;
    try {
        connection = await pool.getConnection();
        const [infoRows] = await connection.query(
                'SELECT VERSION() AS version, DATABASE() AS baseDatos, NOW() AS horaServidor'
                );
        const [tableRows] = await connection.query('SHOW TABLES');
        const tablas = tableRows.map((row) => Object.values(row)[0]);

        return {
            conectado: true,
            host: dbConfig.host,
            port: dbConfig.port,
            user: dbConfig.user,
            database: infoRows[0].baseDatos,
            version: infoRows[0].version,
            horaServidor: infoRows[0].horaServidor,
            tablas
        };
    } finally {
        if (connection) {
            connection.release();
        }
    }
}

async function cerrarPool() {
    try {
        await pool.end();
        console.log('[DB] Pool de conexiones MySQL cerrado correctamente.');
    } catch (error) {
        console.error('[DB] Error al cerrar el pool de MySQL:', error.message);
    }
}

module.exports = {
    pool,
    dbConfig: {
        host: dbConfig.host,
        port: dbConfig.port,
        user: dbConfig.user,
        database: dbConfig.database
    },
    query,
    queryConReintento,
    transaccionConReintento,
    probarConexion,
    cerrarPool
};