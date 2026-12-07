-- =====================================================================
-- Base de datos del Laboratorio Virtual con Node.js (Practica No. 4)
-- Tarea #2: canales analogicos (0-3), digitales (0-1) y salidas digitales (0-1)
--
-- Se ejecuta una sola vez en phpMyAdmin (pestana SQL) o con:
--   mysql -u root < database/lab4_virtual_db.sql
-- El nombre de la base coincide con DB_NAME del archivo .env.
-- =====================================================================

CREATE DATABASE IF NOT EXISTS lab4_virtual_db
    CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE lab4_virtual_db;

-- ---------------------------------------------------------------------
-- 1. Entradas analogicas 0..3 (una fila por canal y por trama)
--    Las paginas ViewChannelN.html leen: SELECT tiempo, valor ... WHERE canal = N
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS canales_analogicos (
    id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    canal      TINYINT UNSIGNED NOT NULL,
    valor      DECIMAL(5,3)     NOT NULL COMMENT 'Voltaje 0.000 - 5.000 V',
    cuenta_adc SMALLINT UNSIGNED NOT NULL COMMENT 'Cuenta cruda del ADC (0-255 u 0-1023)',
    tiempo     DATETIME(3)      NOT NULL COMMENT 'Instante de recepcion de la trama',
    INDEX idx_analogicos_canal_id (canal, id),
    CONSTRAINT chk_canal_analogico CHECK (canal BETWEEN 0 AND 3),
    CONSTRAINT chk_valor_analogico CHECK (valor BETWEEN 0 AND 5)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 2. Entradas digitales 0..1 (una fila por canal y por trama)
--    Las paginas ViewDigitalN.html leen: SELECT tiempo, valor ... WHERE canal = N
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS canales_digitales (
    id     BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    canal  TINYINT UNSIGNED NOT NULL,
    valor  TINYINT UNSIGNED NOT NULL COMMENT '0 o 1',
    tiempo DATETIME(3)      NOT NULL COMMENT 'Instante de recepcion de la trama',
    INDEX idx_digitales_canal_id (canal, id),
    CONSTRAINT chk_canal_digital CHECK (canal BETWEEN 0 AND 1),
    CONSTRAINT chk_valor_digital CHECK (valor IN (0, 1))
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 3. Salidas digitales 0..1: estado ACTUAL (una fila por salida)
--    ToggleDigitalN.html invierte el estado; el puente serial lo lee
--    periodicamente y lo envia al micro solo si cambio.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS salidas_digitales (
    canal       TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    estado      TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '0 = apagada, 1 = encendida',
    actualizado DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                 ON UPDATE CURRENT_TIMESTAMP(3),
    CONSTRAINT chk_canal_salida  CHECK (canal BETWEEN 0 AND 1),
    CONSTRAINT chk_estado_salida CHECK (estado IN (0, 1))
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 4. Historial de cambios de las salidas (quien cambio y cuando)
--    Lo llena el disparador de abajo; sirve para revisar los toggles.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS salidas_digitales_historial (
    id     BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    canal  TINYINT UNSIGNED NOT NULL,
    estado TINYINT UNSIGNED NOT NULL,
    tiempo DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_historial_canal_id (canal, id)
) ENGINE=InnoDB;

DROP TRIGGER IF EXISTS trg_salidas_historial;
DELIMITER $$
CREATE TRIGGER trg_salidas_historial
AFTER UPDATE ON salidas_digitales
FOR EACH ROW
BEGIN
    IF NEW.estado <> OLD.estado THEN
        INSERT INTO salidas_digitales_historial (canal, estado, tiempo)
        VALUES (NEW.canal, NEW.estado, NEW.actualizado);
    END IF;
END$$
DELIMITER ;

-- Las dos salidas existen desde el inicio, apagadas
INSERT IGNORE INTO salidas_digitales (canal, estado) VALUES (0, 0), (1, 0);

-- ---------------------------------------------------------------------
-- Consultas de referencia (no se ejecutan; son para los puentes y paginas)
-- ---------------------------------------------------------------------
-- Guardar una trama (puente serial, Tarea #8):
--   INSERT INTO canales_analogicos (canal, valor, cuenta_adc, tiempo)
--   VALUES (0, ?, ?, ?), (1, ?, ?, ?), (2, ?, ?, ?), (3, ?, ?, ?);
--   INSERT INTO canales_digitales (canal, valor, tiempo) VALUES (0, ?, ?), (1, ?, ?);
--
-- Ultimos 50 datos del canal analogico 2 (ViewChannel2.html):
--   SELECT valor, tiempo FROM canales_analogicos WHERE canal = 2 ORDER BY id DESC LIMIT 50;
--
-- Cambiar de estado la salida 0 (ToggleDigital0.html):
--   UPDATE salidas_digitales SET estado = 1 - estado WHERE canal = 0;
--
-- Estado actual de las salidas (puente serial, Tareas #13 y #15):
--   SELECT canal, estado FROM salidas_digitales WHERE canal IN (0, 1) ORDER BY canal;