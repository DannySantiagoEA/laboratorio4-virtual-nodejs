/**
 * Modulo centralizado de conexion a MySQL para el Laboratorio Virtual (Lab 4).
 * Utiliza un pool de conexiones (mysql2/promise) compartido por:
 *   - Puente 1: bridge-serial-db (RS232 <-> MySQL)
 *   - Puente 2: bridge-db-web    (MySQL <-> WebSockets)
 *
 * Tarea #3 (HU-01) - Interfaces (Universidad del Valle)
 */

const path = require('path');
const mysql = require('mysql2/promise');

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
    probarConexion,
    cerrarPool
};