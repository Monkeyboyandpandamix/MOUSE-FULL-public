-- FRAME-HW: legacy motor telemetry for 3 to 8 motors (was 4 fixed).
-- motorCount is NULL for rows from clients that do not send it.
ALTER TABLE motor_telemetry ADD COLUMN motorCount INTEGER;
ALTER TABLE motor_telemetry ADD COLUMN motor5Rpm REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor6Rpm REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor7Rpm REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor8Rpm REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor5Temp REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor6Temp REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor7Temp REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor8Temp REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor5Current REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor6Current REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor7Current REAL;
ALTER TABLE motor_telemetry ADD COLUMN motor8Current REAL;
