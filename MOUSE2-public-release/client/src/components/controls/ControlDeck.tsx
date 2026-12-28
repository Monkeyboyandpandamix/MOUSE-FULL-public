import { Button } from "@/components/ui/button";
import { Hand, ArrowUpCircle, ArrowDownCircle, Power, AlertOctagon, Navigation, Zap, Lock, Circle, Route } from "lucide-react";
import { useState, useEffect, useRef, useCallback } from "react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { usePermissions } from "@/hooks/usePermissions";
import { useTelemetry } from "@/contexts/TelemetryContext";
import { useAppState } from "@/contexts/AppStateContext";
import { flightSessionsApi, commandsApi } from "@/lib/api";
import { queryClient } from "@/lib/queryClient";
import { dispatchBackendCommand } from "@/lib/commandService";
import {
  DEFAULT_GAMEPAD_INPUT_CONFIG,
  GAMEPAD_ACTIVITY_EVENT,
  readGamepadInputConfig,
  type GamepadInputConfig,
} from "./GamepadController";

interface CustomWidget {
  id: string;
  name: string;
  type: 'button' | 'display';
  targetPage: string;
  command?: string;
  displayValue?: string;
}

interface ControlDeckProps {
  activeTab?: string;
}

export function ControlDeck({ activeTab = 'map' }: ControlDeckProps) {
  const { hasPermission, isLoggedIn } = usePermissions();
  const { selectedDrone } = useAppState();
  
  const canArmDisarm = hasPermission('arm_disarm');
  const canFlightControl = hasPermission('flight_control');
  const hasAnyControlPermission = canArmDisarm || canFlightControl;
  
  const [isArmed, setIsArmed] = useState(false);
  const [gripperOpen, setGripperOpen] = useState(false);
  const [gripperLoading, setGripperLoading] = useState(false);
  const [isReturning, setIsReturning] = useState(false);
  const [customWidgets, setCustomWidgets] = useState<CustomWidget[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [inputConfig, setInputConfig] = useState<GamepadInputConfig>(DEFAULT_GAMEPAD_INPUT_CONFIG);
  const supportsTakeoff = true;
  const flightStartTime = useRef<Date | null>(null);
  const maxAltitudeRef = useRef<number>(0);
  const totalDistanceRef = useRef<number>(0);
  const lastPositionRef = useRef<{lat: number, lng: number} | null>(null);
  // Pad status badge only. The gamepad itself is read by GamepadController,
  // which is mounted on every tab (this deck only renders on the Map tab).
  const [gamepadName, setGamepadName] = useState<string | null>(null);
  const [gamepadActive, setGamepadActive] = useState(false);
  const gamepadActiveTimerRef = useRef<number | null>(null);
  const [leaseHeldBy, setLeaseHeldBy] = useState<string | null>(null);
  const [hasLease, setHasLease] = useState<boolean>(true);

  const getCurrentDroneId = () => selectedDrone?.id || 'default';

  const dispatchCommand = useCallback(
    async (commandType: string, payload: Record<string, unknown> = {}) => {
      return dispatchBackendCommand({
        commandType,
        payload,
        requireConnection: !["gripper_open", "gripper_close", "terminal", "terminal_command"].includes(commandType),
      });
    },
    [],
  );

  // Start flight session automatically on takeoff
  const startFlightSession = async () => {
    try {
      const droneId = getCurrentDroneId();
      const data = await flightSessionsApi.start(droneId);
      if (data.success && data.session) {
        setActiveSessionId(data.session.id);
        setIsRecording(true);
        flightStartTime.current = new Date();
        maxAltitudeRef.current = 0;
        totalDistanceRef.current = 0;
        lastPositionRef.current = null;
        toast.success("Flight recording started");
        queryClient.invalidateQueries({ queryKey: ['/api/flight-sessions'] });
        console.log(`[FLIGHT] Session started: ${data.session.id}`);
      }
    } catch (error) {
      console.error("Failed to start flight session:", error);
      toast.error("Failed to start flight recording");
    }
  };

  // End flight session automatically on landing
  const endFlightSession = async () => {
    if (!activeSessionId && !isRecording) return;
    
    try {
      const droneId = getCurrentDroneId();
      const totalFlightTime = flightStartTime.current 
        ? Math.round((Date.now() - flightStartTime.current.getTime()) / 1000)
        : 0;
      
      const data = await flightSessionsApi.end({
        sessionId: activeSessionId,
        droneId,
        maxAltitude: maxAltitudeRef.current,
        totalDistance: totalDistanceRef.current,
        totalFlightTime,
      });
      if (data.success) {
        setActiveSessionId(null);
        setIsRecording(false);
        flightStartTime.current = null;
        toast.success(`Flight recording saved (${Math.round(totalFlightTime / 60)}m ${totalFlightTime % 60}s)`);
        queryClient.invalidateQueries({ queryKey: ['/api/flight-sessions'] });
        console.log(`[FLIGHT] Session ended`);
      }
    } catch (error) {
      console.error("Failed to end flight session:", error);
      toast.error("Failed to save flight recording");
    }
  };

  // Track telemetry for session stats (uses shared TelemetryProvider)
  const telemetry = useTelemetry();
  useEffect(() => {
    if (typeof telemetry?.armed === "boolean") {
      setIsArmed(telemetry.armed);
    }
  }, [telemetry?.armed]);

  useEffect(() => {
    if (!isRecording || !telemetry) return;
    const altitude = (telemetry as any).altitude;
    const latitude = (telemetry as any).position?.lat ?? (telemetry as any).latitude;
    const longitude = (telemetry as any).position?.lng ?? (telemetry as any).longitude;
    if (altitude && altitude > maxAltitudeRef.current) {
      maxAltitudeRef.current = altitude;
    }
    if (latitude != null && longitude != null && lastPositionRef.current) {
      const dist = calculateDistance(
        lastPositionRef.current.lat, lastPositionRef.current.lng,
        latitude, longitude
      );
      totalDistanceRef.current += dist;
    }
    if (latitude != null && longitude != null) {
      lastPositionRef.current = { lat: latitude, lng: longitude };
    }
  }, [telemetry, isRecording]);

  // Haversine distance calculation
  const calculateDistance = (lat1: number, lon1: number, lat2: number, lon2: number) => {
    const R = 6371e3;
    const p1 = lat1 * Math.PI / 180;
    const p2 = lat2 * Math.PI / 180;
    const dp = (lat2 - lat1) * Math.PI / 180;
    const dl = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dp/2) * Math.sin(dp/2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl/2) * Math.sin(dl/2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  };

  // Warn on page close when flight session is active
  useEffect(() => {
    if (!activeSessionId) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [activeSessionId]);

  // Check for active session on mount
  useEffect(() => {
    const checkActiveSession = async () => {
      try {
        const droneId = getCurrentDroneId();
        const data = await flightSessionsApi.getActive(droneId);
        if (data.session) {
          setActiveSessionId(data.session.id);
          setIsRecording(true);
          flightStartTime.current = new Date(data.session.startTime);
        }
      } catch (error) {
        console.error("Failed to check active session:", error);
      }
    };
    checkActiveSession();
  }, []);

  useEffect(() => {
    const onArmState = (e: CustomEvent<{ armed?: boolean }>) => {
      if (typeof e.detail?.armed === "boolean") {
        setIsArmed(e.detail.armed);
      }
    };
    window.addEventListener("arm-state-changed" as any, onArmState);
    return () => window.removeEventListener("arm-state-changed" as any, onArmState);
  }, []);

  // Follow gripper commands acknowledged elsewhere (the gamepad, the payload
  // panel) so GRAB/RELEASE shows the state the gripper was last sent.
  useEffect(() => {
    const onCommandAck = (e: CustomEvent<{ commandType?: string }>) => {
      if (e.detail?.commandType === "gripper_open") setGripperOpen(true);
      else if (e.detail?.commandType === "gripper_close") setGripperOpen(false);
    };
    window.addEventListener("command-acked" as any, onCommandAck);
    return () => window.removeEventListener("command-acked" as any, onCommandAck);
  }, []);

  // Poll command lease status when a drone with connection is selected
  useEffect(() => {
    const connectionString = String(selectedDrone?.connectionString || "").trim();
    if (!connectionString || !isLoggedIn) {
      setLeaseHeldBy(null);
      setHasLease(true);
      return;
    }
    const poll = () => {
      commandsApi.getLease(connectionString).then((res) => {
        setHasLease(res.hasLease);
        setLeaseHeldBy(res.lease && !res.hasLease ? res.lease.heldBy : null);
      }).catch(() => {
        setLeaseHeldBy(null);
        setHasLease(true);
      });
    };
    poll();
    const interval = setInterval(poll, 10000);
    return () => clearInterval(interval);
  }, [selectedDrone?.connectionString, selectedDrone?.id, isLoggedIn]);

  useEffect(() => {
    const loadInputConfig = () => {
      const next = readGamepadInputConfig();
      if (next) setInputConfig(next);
    };
    loadInputConfig();
    window.addEventListener("input-settings-changed" as any, loadInputConfig);
    return () => window.removeEventListener("input-settings-changed" as any, loadInputConfig);
  }, []);

  // Track gamepad connect/disconnect so the UI can show a status badge.
  useEffect(() => {
    const refresh = () => {
      const pads = navigator.getGamepads?.() ?? [];
      const first = Array.from(pads).find(Boolean) as Gamepad | undefined;
      setGamepadName(first ? first.id : null);
    };
    const onConnect = (e: GamepadEvent) => setGamepadName(e.gamepad.id);
    const onDisconnect = () => refresh();
    refresh();
    window.addEventListener("gamepadconnected", onConnect as any);
    window.addEventListener("gamepaddisconnected", onDisconnect as any);
    return () => {
      window.removeEventListener("gamepadconnected", onConnect as any);
      window.removeEventListener("gamepaddisconnected", onDisconnect as any);
    };
  }, []);

  // "Pad: live" while GamepadController reports stick or button input.
  useEffect(() => {
    const onActivity = () => {
      setGamepadActive(true);
      if (gamepadActiveTimerRef.current) window.clearTimeout(gamepadActiveTimerRef.current);
      gamepadActiveTimerRef.current = window.setTimeout(() => setGamepadActive(false), 600);
    };
    window.addEventListener(GAMEPAD_ACTIVITY_EVENT, onActivity);
    return () => {
      window.removeEventListener(GAMEPAD_ACTIVITY_EVENT, onActivity);
      if (gamepadActiveTimerRef.current) window.clearTimeout(gamepadActiveTimerRef.current);
    };
  }, []);

  // Load custom widgets from localStorage
  useEffect(() => {
    const loadWidgets = () => {
      const saved = localStorage.getItem('mouse_gui_widgets');
      if (saved) {
        try {
          setCustomWidgets(JSON.parse(saved));
        } catch {}
      }
    };
    loadWidgets();
    
    // Listen for gui-config-changed events
    const handleConfigChange = (e: CustomEvent) => {
      if (e.detail?.widgets) {
        setCustomWidgets(e.detail.widgets);
      } else {
        loadWidgets();
      }
    };
    window.addEventListener('gui-config-changed' as any, handleConfigChange);
    return () => window.removeEventListener('gui-config-changed' as any, handleConfigChange);
  }, []);

  const executeWidgetCommand = (widget: CustomWidget) => {
    if (widget.type === "display") return;
    if (widget.command) {
      void dispatchCommand("terminal", { command: widget.command })
        .then(() => {
          toast.success(`Executed: ${widget.name}`);
        })
        .catch((error) => {
          toast.error(error instanceof Error ? error.message : "Command execution failed");
        });
    }
  };

  // Filter widgets for current page
  const pageWidgets = customWidgets.filter(w => w.targetPage === activeTab);
  const displayWidgets = pageWidgets.filter(w => w.type === "display");
  const actionWidgets = pageWidgets.filter(w => w.type !== "display");

  // RTL flies back to the home point the autopilot recorded (normally where it
  // armed). It does not use the base location saved in Settings: that is
  // never sent to the vehicle, so the button must not claim to go there.
  const handleReturnToLaunch = async () => {
    if (!canFlightControl) {
      toast.error("You don't have flight control permission");
      return;
    }
    if (!isArmed) {
      toast.error("System must be armed to return to launch");
      return;
    }
    try {
      setIsReturning(true);
      await dispatchCommand("rtl");
      toast.success("RTL acknowledged: returning to the launch/home point the autopilot recorded");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to send RTL command");
    } finally {
      setIsReturning(false);
    }
  };

  // Show restricted view for users without control permissions
  if (!hasAnyControlPermission) {
    return (
      <div className="h-auto min-h-[120px] sm:min-h-[140px] lg:h-40 border-t border-border bg-card/80 backdrop-blur-md p-2 sm:p-4 flex items-center justify-center shrink-0 z-50">
        <div className="flex flex-col items-center gap-2 text-muted-foreground">
          <Lock className="h-8 w-8" />
          <span className="text-sm font-medium">View-Only Mode</span>
          <span className="text-xs">Flight controls require operator or admin permissions</span>
        </div>
      </div>
    );
  }

  const leaseBlocked = Boolean(leaseHeldBy);

  return (
    <div className="h-auto min-h-[120px] sm:min-h-[140px] lg:h-40 border-t border-border bg-card/80 backdrop-blur-md p-2 sm:p-4 flex flex-wrap sm:flex-nowrap gap-2 sm:gap-4 shrink-0 z-50 overflow-x-auto">
      
      {/* Lease status — another user controls this drone */}
      {leaseBlocked && (
        <div className="flex items-center gap-2 px-3 py-1.5 bg-amber-500/20 border border-amber-500/50 rounded-md shrink-0 w-full sm:w-auto">
          <Lock className="h-4 w-4 text-amber-600" />
          <span className="text-[10px] sm:text-xs font-medium text-amber-700 dark:text-amber-400">
            Controlled by {leaseHeldBy}
          </span>
        </div>
      )}

      {/* Recording Indicator */}
      {isRecording && (
        <div className="flex items-center gap-1 px-2 py-1 bg-destructive/20 border border-destructive/50 rounded-md shrink-0">
          <Circle className="h-3 w-3 fill-destructive text-destructive animate-pulse" />
          <span className="text-[10px] font-mono text-destructive font-semibold">REC</span>
        </div>
      )}

      {/* Gamepad / Joystick Status */}
      {gamepadName && (
        <div
          className={cn(
            "flex items-center gap-1.5 px-2 py-1 rounded-md shrink-0 border",
            gamepadActive
              ? "bg-emerald-500/20 border-emerald-500/60 text-emerald-700 dark:text-emerald-400"
              : "bg-muted border-border text-muted-foreground"
          )}
          title={`${gamepadName}${inputConfig.gamepadDevice === "none" ? " — disabled in Settings" : ""}`}
          data-testid="badge-gamepad-status"
        >
          <Circle className={cn("h-2 w-2", gamepadActive ? "fill-emerald-500 text-emerald-500" : "fill-current")} />
          <span className="text-[10px] font-mono uppercase tracking-wider">
            {inputConfig.gamepadDevice === "none" ? "Pad: idle" : gamepadActive ? "Pad: live" : "Pad: ready"}
          </span>
        </div>
      )}

      {/* Arming Panel */}
      <div className="flex flex-col gap-1 sm:gap-2 w-24 sm:w-36 shrink-0">
        <span className="text-[8px] sm:text-[10px] font-mono text-muted-foreground uppercase tracking-widest">Master</span>
        <Button 
          variant="outline" 
          className={cn(
            "h-full flex flex-col gap-1 border-2",
            !canArmDisarm && "opacity-50 cursor-not-allowed",
            isArmed 
              ? "bg-destructive/10 border-destructive text-destructive hover:bg-destructive/20 hover:text-destructive" 
              : "bg-emerald-500/10 border-emerald-500 text-emerald-500 hover:bg-emerald-500/20 hover:text-emerald-500"
          )}
          disabled={!canArmDisarm || leaseBlocked}
          onClick={async () => {
            if (!canArmDisarm) {
              toast.error("You don't have permission to arm/disarm");
              return;
            }
            const newArmed = !isArmed;
            try {
              await dispatchCommand(newArmed ? "arm" : "disarm");
              toast.info(`Command acknowledged. Waiting for telemetry to confirm ${newArmed ? "armed" : "disarmed"} state.`);
            } catch (error) {
              toast.error(error instanceof Error ? error.message : "Arm/disarm command failed");
            }
          }}
          data-testid="button-arm-toggle"
        >
          <Power className="h-6 w-6" />
          <span className="font-bold tracking-wider text-[10px]">{isArmed ? "DISARM" : "ARM"}</span>
        </Button>
      </div>

      {/* Flight Modes */}
      <div className="flex flex-col gap-1 sm:gap-2 flex-1 min-w-0">
        <span className="text-[8px] sm:text-[10px] font-mono text-muted-foreground uppercase tracking-widest">Flight Controls</span>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 sm:gap-3 h-full">
          <Button 
            variant="secondary" 
            className={cn(
              "h-full flex flex-col gap-1 hover:bg-primary/20 hover:text-primary transition-colors p-2",
              !canFlightControl && "opacity-50 cursor-not-allowed"
            )}
            disabled={!isArmed || !canFlightControl || !supportsTakeoff || leaseBlocked}
            onClick={async () => {
              if (!canFlightControl) {
                toast.error("You don't have flight control permission");
                return;
              }
              if (!supportsTakeoff) {
                toast.error("Takeoff command is disabled until a safe backend takeoff path is configured");
                return;
              }
              try {
                await dispatchCommand("takeoff");
                toast.success("Initiating takeoff sequence...");
                await startFlightSession();
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Takeoff failed");
              }
            }}
            data-testid="button-takeoff"
          >
            <ArrowUpCircle className="h-5 w-5" />
            <span className="text-[10px] font-mono">TAKEOFF</span>
          </Button>
          
          <Button 
            variant="secondary" 
            className={cn(
              "h-full flex flex-col gap-1 hover:bg-primary/20 hover:text-primary transition-colors p-2",
              isReturning && "bg-amber-500/20 border-amber-500 text-amber-500",
              !canFlightControl && "opacity-50 cursor-not-allowed"
            )}
            disabled={!isArmed || !canFlightControl || leaseBlocked}
            onClick={handleReturnToLaunch}
            aria-label="RTL: return to launch point"
            title={!canFlightControl ? "No flight control permission" : "Return to launch: flies back to the home point the autopilot recorded (normally where it armed), not the base set in Settings"}
            data-testid="button-rtl"
          >
            <Navigation className={cn("h-5 w-5", isReturning && "animate-pulse")} />
            <span className="text-[10px] font-mono">RTL</span>
          </Button>
          
          <Button 
            variant="secondary" 
            className={cn(
              "h-full flex flex-col gap-1 hover:bg-primary/20 hover:text-primary transition-colors p-2",
              !canFlightControl && "opacity-50 cursor-not-allowed"
            )}
            disabled={!isArmed || !canFlightControl}
            onClick={async () => {
              if (!canFlightControl) {
                toast.error("You don't have flight control permission");
                return;
              }
              try {
                await dispatchCommand("land");
                toast.success("Initiating landing sequence...");
                await endFlightSession();
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Landing command failed");
              }
            }}
            data-testid="button-land"
          >
            <ArrowDownCircle className="h-5 w-5" />
            <span className="text-[10px] font-mono">LAND</span>
          </Button>

          <Button 
            variant="destructive" 
            className={cn(
              "h-full flex flex-col gap-1 bg-destructive text-destructive-foreground hover:bg-destructive/90 p-2",
              canArmDisarm && "animate-pulse",
              !canArmDisarm && "opacity-50 cursor-not-allowed"
            )}
            // The server checks arm_disarm for abort (it can end a flight), not flight_control.
            disabled={!canArmDisarm}
            title={canArmDisarm ? "Abort: switch to the emergency recovery mode (LAND by default)" : "Abort needs the arm/disarm permission"}
            onClick={async () => {
              if (!canArmDisarm) {
                toast.error("You don't have arm/disarm permission, which abort needs");
                return;
              }
              try {
                await dispatchCommand("abort");
                toast.error("ABORT SENT - vehicle switching to emergency recovery mode (LAND by default)", { duration: 5000 });
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Abort command failed");
              }
            }}
            data-testid="button-abort"
          >
            <AlertOctagon className="h-5 w-5" />
            <span className="text-[10px] font-mono font-bold">ABORT</span>
          </Button>

          <Button
            variant="secondary"
            className={cn(
              "h-full flex flex-col gap-1 hover:bg-primary/20 hover:text-primary transition-colors p-2",
              !canFlightControl && "opacity-50 cursor-not-allowed"
            )}
            disabled={!isArmed || !canFlightControl}
            onClick={async () => {
              if (!canFlightControl) {
                toast.error("You don't have flight control permission");
                return;
              }
              try {
                await dispatchCommand("backtrace");
                toast.info("Backtrace acknowledged");
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Backtrace command failed");
              }
            }}
            data-testid="button-backtrace"
          >
            <Route className="h-5 w-5" />
            <span className="text-[10px] font-mono">BACKTRACE</span>
          </Button>
        </div>
      </div>

      {/* Payload Control */}
      <div className="flex flex-col gap-1 sm:gap-2 w-24 sm:w-36 shrink-0">
        <span className="text-[8px] sm:text-[10px] font-mono text-muted-foreground uppercase tracking-widest">Payload</span>
        <Button 
          variant="outline"
          className={cn(
            "h-full flex flex-col gap-1 relative overflow-hidden",
            (!canFlightControl || gripperLoading) && "opacity-50 cursor-not-allowed",
            gripperOpen ? "border-amber-500 text-amber-500" : "border-primary text-primary"
          )}
          disabled={!canFlightControl || gripperLoading}
          onClick={async () => {
            if (!canFlightControl || gripperLoading) {
              if (!canFlightControl) toast.error("You don't have flight control permission");
              return;
            }
            
            setGripperLoading(true);
            const newState = !gripperOpen;
            const action = newState ? "gripper_open" : "gripper_close";
            
            try {
              await dispatchCommand(action);
              setGripperOpen(newState);
              toast.success(newState ? "Gripper opened" : "Gripper closed");
            } catch (e) {
              toast.error(e instanceof Error ? e.message : "Gripper control failed");
            } finally {
              setGripperLoading(false);
            }
          }}
          data-testid="button-gripper"
        > 
          <div className={cn(
            "absolute inset-0 opacity-10 transition-colors",
             gripperOpen ? "bg-amber-500" : "bg-primary"
          )} />
          <Hand className={cn("h-6 w-6 transition-transform", gripperLoading ? "animate-pulse" : "", gripperOpen ? "scale-x-[-1]" : "")} />
          <span className="font-bold tracking-wider text-[10px]">{gripperLoading ? "..." : (gripperOpen ? "RELEASE" : "GRAB")}</span>
        </Button>
      </div>

      {/* Custom Widgets */}
      {pageWidgets.length > 0 && (
        <div className="flex flex-col gap-1 sm:gap-2 min-w-0 shrink-0">
          <span className="text-[8px] sm:text-[10px] font-mono text-muted-foreground uppercase tracking-widest">Custom</span>
          <div className="flex gap-2 h-full">
            {displayWidgets.map(widget => (
              <div
                key={widget.id}
                className="h-full flex flex-col gap-1 px-3 py-2 rounded-md border-2 border-muted bg-muted/30 min-w-[80px] justify-center"
                data-testid={`widget-display-${widget.id}`}
              >
                <span className="text-[10px] font-mono truncate max-w-[60px] text-muted-foreground">{widget.name}</span>
                <span className="text-xs font-semibold truncate">{widget.displayValue ?? "—"}</span>
              </div>
            ))}
            {actionWidgets.map(widget => (
              <Button
                key={widget.id}
                variant="outline"
                className="h-full flex flex-col gap-1 px-3 border-2 border-purple-500/50 hover:bg-purple-500/20 hover:text-purple-400 min-w-[80px]"
                onClick={() => executeWidgetCommand(widget)}
                data-testid={`widget-button-${widget.id}`}
              >
                <Zap className="h-5 w-5 text-purple-400" />
                <span className="text-[10px] font-mono truncate max-w-[60px]">{widget.name}</span>
              </Button>
            ))}
          </div>
        </div>
      )}

    </div>
  );
}
