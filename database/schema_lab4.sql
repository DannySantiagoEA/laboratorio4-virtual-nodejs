-- =============================================================================
-- UNIVERSIDAD DEL VALLE - ESCUELA DE INGENIERIA ELECTRICA Y ELECTRONICA
-- INTERFACES (710044M) - PRACTICA DE LABORATORIO No. 4 (NODE.JS + MYSQL)
-- Esquema relacional para:
--   - 4 canales analogicos (0-3) -> ViewChannel0.html .. ViewChannel3.html
--   - 2 entradas digitales (0-1) -> ViewDigital0.html .. ViewDigital1.html
--   - 2 salidas digitales  (0-1) -> ToggleDigital0.html .. ToggleDigital1.html
-- =============================================================================

CREATE DATABASE IF NOT EXISTS lab4_virtual_db
    CHARACTER SET utf8mb4
    COLLATE utf8mb4_unicode_ci;

USE lab4_virtual_db;

-- 1. Serie temporal de los 4 canales analogicos (0, 1, 2, 3)
CREATE TABLE IF NOT EXISTS lecturas_analogicas (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    canal TINYINT UNSIGNED NOT NULL COMMENT 'Canal analogico: 0, 1, 2 o 3',
    valor DECIMAL(6,3) NOT NULL COMMENT 'Voltaje medido (0.000 a 5.000 V)',
    tiempo_seg DECIMAL(10,3) NOT NULL COMMENT 'Tiempo relativo en segundos desde inicio de sesion',
    fecha_hora DATETIME(3) NOT NULL COMMENT 'Marca temporal exacta con milisegundos (Dato Vs. Tiempo)',
    INDEX idx_analog_canal_id (canal, id),
    INDEX idx_analog_fecha (fecha_hora)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Serie temporal de las 2 entradas digitales (0, 1)
CREATE TABLE IF NOT EXISTS lecturas_digitales (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    canal TINYINT UNSIGNED NOT NULL COMMENT 'Canal digital de entrada: 0 o 1',
    valor TINYINT(1) NOT NULL COMMENT 'Estado logico: 0 (LOW) o 1 (HIGH)',
    tiempo_seg DECIMAL(10,3) NOT NULL COMMENT 'Tiempo relativo en segundos desde inicio de sesion',
    fecha_hora DATETIME(3) NOT NULL COMMENT 'Marca temporal exacta con milisegundos (Dato Vs. Tiempo)',
    INDEX idx_digital_canal_id (canal, id),
    INDEX idx_digital_fecha (fecha_hora)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Estado actual de las 2 salidas digitales remotas (HU-03 y HU-07)
CREATE TABLE IF NOT EXISTS salidas_digitales (
    canal TINYINT UNSIGNED PRIMARY KEY COMMENT 'Salida digital: 0 o 1',
    estado TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Estado actual: 0 (OFF) o 1 (ON)',
    actualizado_en DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Semilla inicial de salidas digitales en estado apagado (0)
INSERT IGNORE INTO salidas_digitales (canal, estado) VALUES (0, 0), (1, 0);