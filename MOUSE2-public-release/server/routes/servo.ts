// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { safeSpawn as spawn } from "../bridge";
import { existsSync } from "fs";
import path from "path";
import { PYTHON_EXEC, SCRIPTS_DIR } from "./shared";
import type { RouteDeps } from "./deps";

export function registerServoRoutes(app: Express, deps: RouteDeps): void {
  // Servo/Gripper control endpoints (for Raspberry Pi deployment)
  app.post("/api/servo/control", async (req, res) => {
    try {
      const { action, angle } = req.body;
      
      if (!action || !['open', 'close', 'angle'].includes(action)) {
        return res.status(400).json({ error: "Invalid action. Use 'open', 'close', or 'angle'" });
      }
      
      // The angle reaches the servo script as a command-line value; refuse
      // anything that is not a whole number of degrees from 0 to 180.
      if (action === 'angle') {
        const a = Number(angle);
        if (angle === undefined || angle === null || angle === "" || !Number.isInteger(a) || a < 0 || a > 180) {
          return res.status(400).json({ error: "angle must be a whole number from 0 to 180" });
        }
      }

      // Check if running on Raspberry Pi
      const isRaspberryPi = process.env.DEVICE_ROLE === 'ONBOARD' || 
                           existsSync('/sys/firmware/devicetree/base/model');
      
      // If not on Pi, reject to avoid false-positive command execution.
      if (!isRaspberryPi) {
        return res.status(503).json({
          success: false,
          error: "Servo control requires onboard hardware runtime",
          action,
        });
      }
      
      // On Pi, try to call Python script
      const args = [path.join(SCRIPTS_DIR, 'servo_control.py'), action, '--json'];
      if (action === 'angle') {
        args.push('--value', String(Number(angle)));
      }
      
      const python = spawn(PYTHON_EXEC, args);
      let output = '';
      let errorOutput = '';
      let responded = false;
      
      python.stdout.on('data', (data: Buffer) => {
        output += data.toString();
      });
      
      python.stderr.on('data', (data: Buffer) => {
        errorOutput += data.toString();
      });
      
      python.on('error', (err) => {
        if (!responded) {
          responded = true;
          return res.status(500).json({
            success: false,
            error: "Servo control bridge failed to start",
            details: err?.message || String(err),
          });
        }
      });
      
      python.on('close', (code: number) => {
        if (responded) return;
        responded = true;
        
        if (code !== 0) {
          return res.status(500).json({ 
            error: "Servo control failed", 
            details: errorOutput || output,
            code 
          });
        }
        
        try {
          const result = JSON.parse(output);
          res.json(result);
        } catch (e) {
          res.json({ success: true, message: output.trim() });
        }
      });
      
    } catch (error) {
      res.status(500).json({ error: "Servo control error", details: String(error) });
    }
  });

  app.get("/api/servo/status", async (req, res) => {
    try {
      const isRaspberryPi = process.env.DEVICE_ROLE === 'ONBOARD' || 
                           existsSync('/sys/firmware/devicetree/base/model');
      
      res.json({
        available: isRaspberryPi,
        platform: isRaspberryPi ? 'raspberry_pi' : 'other',
        gpio_pin: 4,
        message: isRaspberryPi ? 'Servo controller available' : 'Servo control simulated (not on Raspberry Pi)'
      });
    } catch (error) {
      res.status(500).json({ error: "Status check failed" });
    }
  });
}
