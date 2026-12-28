import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Terminal,
  Save,
  Play,
  RefreshCw,
  Copy,
  Edit,
  Check,
  X,
  Zap,
  Navigation,
  Camera,
  MapPin,
  Radio,
  Video,
  Settings,
  Shield,
  Plus,
  Trash2,
} from "lucide-react";
import { useState, useEffect, useCallback } from "react";
import { toast } from "sonner";
import { usePermissions } from "@/hooks/usePermissions";
import { dispatchBackendCommand } from "@/lib/commandService";
import { Lock } from "lucide-react";
import { parseTerminalCommand } from "@shared/terminalCommands";

interface SystemCommand {
  id: string;
  name: string;
  description: string;
  category: 'arming' | 'flight' | 'navigation' | 'telemetry' | 'camera' | 'video' | 'system' | 'payload';
  command: string;
  parameters?: { name: string; description: string; default: string }[];
  lastExecuted?: string;
}

/**
 * Whether the backend can run a terminal command: the single source of truth
 * for what this panel shows, saves and sends. It is the server's own parser
 * (shared/terminalCommands.ts, used by /api/commands/dispatch), so the panel
 * and the server cannot disagree.
 */
export function isBackendSupportedTerminalCommand(command: string): boolean {
  return parseTerminalCommand(command).ok;
}

/** A parameter read or write: the server also wants the parameter panel's permissions for it. */
export function isTerminalParameterCommand(command: string): boolean {
  const parsed = parseTerminalCommand(command);
  return parsed.ok && parsed.parameter;
}

// Built-in presets: only commands the backend runs (TERM-PRESETS). Every entry
// must pass isBackendSupportedTerminalCommand (terminalPresets.test.ts checks).
// The panel does not fill in ${...} placeholders, so commands are concrete.
// Parameter names were checked in ArduCopter SITL; a vehicle without one times
// out and the command is reported failed. The backend refuses parameter writes
// while armed and reads every write back.
export const DEFAULT_TERMINAL_COMMANDS: SystemCommand[] = [
  // Payload / Gripper Commands
  {
    id: "gripper_open",
    name: "Open Gripper",
    description: "Opens the gripper to release payload",
    category: "payload",
    command: "mavlink_shell 'servo set 9 2000'",
  },
  {
    id: "gripper_close",
    name: "Close Gripper",
    description: "Closes the gripper to grab payload",
    category: "payload",
    command: "mavlink_shell 'servo set 9 1000'",
  },

  // Object Avoidance (parameter writes: disarmed only)
  {
    id: "avoidance_enable",
    name: "Enable Object Avoidance",
    description: "Sets AVOID_ENABLE to 3 (avoid the fence and proximity-sensor obstacles, the ArduPilot default). Vehicle must be disarmed.",
    category: "navigation",
    command: "mavlink_shell 'param set AVOID_ENABLE 3'",
  },
  {
    id: "avoidance_disable",
    name: "Disable Object Avoidance",
    description: "Sets AVOID_ENABLE to 0 (no fence or obstacle avoidance). Vehicle must be disarmed.",
    category: "navigation",
    command: "mavlink_shell 'param set AVOID_ENABLE 0'",
  },
  {
    id: "avoidance_status",
    name: "Show Avoidance Setting",
    description: "Reads AVOID_ENABLE from the flight controller (bitmask: 1 fence, 2 proximity sensor, 4 beacon fence)",
    category: "navigation",
    command: "mavlink_shell 'param show AVOID_ENABLE'",
  },

  // GPS selection (parameter writes: disarmed only)
  {
    id: "dual_gps_mode",
    name: "Enable Dual GPS Blending",
    description: "Sets GPS_AUTO_SWITCH to 2 (blend the GPS receivers, weighted by GPS_BLEND_MASK). Needs two GPS receivers to have an effect. Vehicle must be disarmed.",
    category: "navigation",
    command: "mavlink_shell 'param set GPS_AUTO_SWITCH 2'",
  },
  {
    id: "gps_use_best",
    name: "Use Best GPS",
    description: "Sets GPS_AUTO_SWITCH to 1 (use the receiver with the better fix, the ArduPilot default). Vehicle must be disarmed.",
    category: "navigation",
    command: "mavlink_shell 'param set GPS_AUTO_SWITCH 1'",
  },
  {
    id: "gps_switch_status",
    name: "Show GPS Switching Setting",
    description: "Reads GPS_AUTO_SWITCH from the flight controller (0 primary, 1 best, 2 blend)",
    category: "navigation",
    command: "mavlink_shell 'param show GPS_AUTO_SWITCH'",
  },

  // GPS-Denied Navigation
  {
    id: "gps_denied_enable",
    name: "Use Non-GPS Navigation (EKF Source Set)",
    description: "Switches the flight controller's EKF3 to a non-GPS source set (MAV_CMD_SET_EKF_SOURCE_SET). Configure the source sets first in the GPS-Denied Navigation panel; the on-board switcher normally does this automatically on GPS loss.",
    category: "navigation",
    command: "mavlink_shell 'ekf source set 2'",
  },
  {
    id: "gps_denied_disable",
    name: "Return to GPS Navigation (EKF Source Set 1)",
    description: "Switches the flight controller's EKF3 back to source set 1 (GPS).",
    category: "navigation",
    command: "mavlink_shell 'ekf source set 1'",
  },

  // Arming Commands
  {
    id: "arm_system",
    name: "Arm System",
    description: "Arms the drone motors for flight",
    category: "arming",
    command: "mavlink_shell 'arm throttle'",
  },
  {
    id: "disarm_system",
    name: "Disarm System",
    description: "Disarms the drone motors",
    category: "arming",
    command: "mavlink_shell 'disarm'",
  },
  {
    id: "force_disarm",
    name: "Force Disarm (Emergency)",
    description: "Emergency disarm - kills motors immediately",
    category: "arming",
    command: "mavlink_shell 'disarm force'",
  },

  // Flight Commands
  {
    id: "land",
    name: "Land",
    description: "Initiates controlled landing at current position",
    category: "flight",
    command: "mavlink_shell 'mode land'",
  },
  {
    id: "rtl",
    name: "Return to Launch",
    description: "Returns to home position and lands",
    category: "flight",
    command: "mavlink_shell 'mode rtl'",
  },
  {
    id: "hover",
    name: "Hover/Loiter",
    description: "Maintains current position",
    category: "flight",
    command: "mavlink_shell 'mode loiter'",
  },

  // Mission Commands
  {
    id: "start_mission",
    name: "Start Mission",
    description: "Begins autonomous mission execution",
    category: "navigation",
    command: "mavlink_shell 'mode auto'",
  },
  {
    id: "pause_mission",
    name: "Pause Mission",
    description: "Pauses current mission and holds position",
    category: "navigation",
    command: "mavlink_shell 'mode loiter'",
  },
  {
    id: "resume_mission",
    name: "Resume Mission",
    description: "Resumes paused mission from current waypoint",
    category: "navigation",
    command: "mavlink_shell 'mode auto'",
  },

  // Configuration read-back (no lease, no write)
  {
    id: "fence_status",
    name: "Show Geofence Setting",
    description: "Reads FENCE_ENABLE from the flight controller (0 off, 1 on)",
    category: "telemetry",
    command: "mavlink_shell 'param show FENCE_ENABLE'",
  },
  {
    id: "lidar_status",
    name: "Show Rangefinder Type",
    description: "Reads RNGFND1_TYPE from the flight controller (0 means no rangefinder configured)",
    category: "telemetry",
    command: "mavlink_shell 'param show RNGFND1_TYPE'",
  },

  // Camera Commands
  {
    id: "gimbal_nadir",
    name: "Gimbal to Nadir",
    description: "Points gimbal straight down (-90°)",
    category: "camera",
    command: "mavlink_shell 'gimbal pitch -90'",
  },
  {
    id: "gimbal_forward",
    name: "Gimbal Forward",
    description: "Points gimbal forward (0°)",
    category: "camera",
    command: "mavlink_shell 'gimbal pitch 0'",
  },

  // System Commands
  {
    id: "reboot_fc",
    name: "Reboot Flight Controller",
    description: "Reboots the flight controller (refused while armed)",
    category: "system",
    command: "mavlink_shell 'reboot'",
  },
];

const filterSupported = (list: SystemCommand[]) =>
  list.filter((cmd) => isBackendSupportedTerminalCommand(String(cmd?.command || "")));

/**
 * The user's saved commands the backend can run, plus any built-in preset the
 * saved list lacks (built-ins cannot be deleted, so a missing one is new, e.g.
 * the parameter presets added with TERM-PRESETS).
 */
export function mergeWithBuiltInPresets(saved: SystemCommand[] | null | undefined): SystemCommand[] {
  const supported = filterSupported(Array.isArray(saved) ? saved : []);
  const ids = new Set(supported.map((c) => c.id));
  return [...supported, ...DEFAULT_TERMINAL_COMMANDS.filter((c) => !ids.has(c.id))];
}

/** Hides parameter commands from a user the server would refuse them to (no fake buttons). */
export function presetsForUser(list: SystemCommand[], canUseParameters: boolean): SystemCommand[] {
  return canUseParameters ? list : list.filter((c) => !isTerminalParameterCommand(c.command));
}

/** "AVOID_ENABLE = 3" for a parameter command's result (param show value, param set readback). */
export function describeTerminalResult(result: unknown): string | undefined {
  const r = result as { name?: unknown; value?: unknown } | null | undefined;
  if (!r || typeof r.name !== "string" || typeof r.value !== "number") return undefined;
  return `${r.name} = ${r.value}`;
}

const CATEGORY_ORDER: SystemCommand["category"][] = ['arming', 'flight', 'navigation', 'payload', 'telemetry', 'camera', 'video', 'system'];

export function TerminalCommandsPanel() {
  const { hasPermission } = usePermissions();
  const canRunTerminal = hasPermission('run_terminal');
  // What the parameter panel needs (server: TERMINAL_PARAM_PERMISSIONS).
  const canUseParameters = hasPermission('system_settings') && hasPermission('flight_control');
  const [commands, setCommands] = useState<SystemCommand[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedCommand, setSelectedCommand] = useState<SystemCommand | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [editedCommand, setEditedCommand] = useState<SystemCommand | null>(null);
  const [executionLog, setExecutionLog] = useState<{ command: string; timestamp: string; status: string; detail?: string }[]>([]);
  const [activeCategory, setActiveCategory] = useState<string>('arming');
  const [showAddCommand, setShowAddCommand] = useState(false);
  const [newCommand, setNewCommand] = useState({
    name: "",
    description: "",
    category: "system" as SystemCommand['category'],
    command: ""
  });

  useEffect(() => {
    if (!canRunTerminal) {
      setLoading(false);
      return;
    }
    const showBuiltInsOnly = () => setCommands(filterSupported(DEFAULT_TERMINAL_COMMANDS));
    fetch("/api/terminal-commands")
      .then(async (r) => ({ ok: r.ok, data: await r.json().catch(() => null) }))
      .then(({ ok, data }) => {
        const saved: SystemCommand[] | null =
          ok && data?.success && Array.isArray(data?.commands) ? data.commands : null;
        if (!saved) {
          // The saved catalog could not be read (server error, refused): show the
          // built-ins, but never write them over a catalog that may exist.
          showBuiltInsOnly();
          toast.warning("Could not load the saved command catalog; showing the built-in commands");
        } else if (saved.length > 0) {
          setCommands(mergeWithBuiltInPresets(saved));
        } else {
          // First load (or user has cleared everything) — seed the editable
          // catalog with the built-in defaults and persist so reloads keep them.
          const seeded = filterSupported(DEFAULT_TERMINAL_COMMANDS);
          setCommands(seeded);
          fetch("/api/terminal-commands", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ commands: seeded }),
          }).catch(() => {});
        }
      })
      .catch(showBuiltInsOnly)
      .finally(() => setLoading(false));
  }, [canRunTerminal]);

  const persistCommands = useCallback(async (nextCommands: SystemCommand[]) => {
    try {
      const res = await fetch("/api/terminal-commands", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commands: nextCommands }),
      });
      if (!res.ok) throw new Error("Persist failed");
    } catch (e) {
      console.warn("[TerminalCommands] persist failed:", e);
      toast.error("Failed to save commands");
    }
  }, []);

  const handleSave = () => {
    if (!editedCommand) return;
    if (!isBackendSupportedTerminalCommand(editedCommand.command)) {
      toast.error("This panel only supports commands with a safe backend implementation.");
      return;
    }
    const next = commands.map(c => c.id === editedCommand.id ? editedCommand : c);
    setCommands(next);
    setSelectedCommand(editedCommand);
    setIsEditing(false);
    void persistCommands(next);
    toast.success("Command saved");
  };

  const handleExecute = useCallback(async (cmd: SystemCommand) => {
    const timestamp = new Date().toISOString();
    setExecutionLog(prev => [{ command: cmd.command, timestamp, status: 'queued' }, ...prev].slice(0, 50));

    try {
      const command = await dispatchBackendCommand({
        commandType: "terminal",
        payload: { command: cmd.command },
        timeoutMs: 15000,
      });
      const detail = describeTerminalResult(command?.result);
      setExecutionLog((prev) =>
        [{ command: cmd.command, timestamp: new Date().toISOString(), status: String(command?.status || "acked"), detail }, ...prev].slice(0, 50),
      );

      setCommands(prev => prev.map(c => c.id === cmd.id ? { ...c, lastExecuted: new Date().toISOString() } : c));
      toast.success(detail ? `${cmd.name}: ${detail}` : `Executed: ${cmd.name}`);
    } catch (error) {
      setExecutionLog((prev) =>
        [{
          command: cmd.command,
          timestamp: new Date().toISOString(),
          status: "failed",
          detail: error instanceof Error ? error.message : undefined,
        }, ...prev].slice(0, 50),
      );
      toast.error(error instanceof Error ? error.message : "Command execution failed");
    }
  }, []);

  // Allow custom widget buttons to trigger terminal commands by command string.
  useEffect(() => {
    const handleExternalExecute = (e: CustomEvent<{ command?: string }>) => {
      const commandText = e.detail?.command?.trim();
      if (!commandText) return;
      if (!isBackendSupportedTerminalCommand(commandText)) {
        toast.error("External command blocked: no safe backend implementation exists for it.");
        return;
      }
      const matched = commands.find((cmd) => cmd.command.trim() === commandText);
      if (matched) {
        handleExecute(matched);
      } else {
        const adHoc: SystemCommand = {
          id: `adhoc_${Date.now()}`,
          name: "External Command",
          description: "Triggered from custom widget",
          category: "system",
          command: commandText,
        };
        handleExecute(adHoc);
      }
    };

    window.addEventListener('execute-command' as any, handleExternalExecute);
    return () => window.removeEventListener('execute-command' as any, handleExternalExecute);
  }, [commands, handleExecute]);

  const handleCopy = (cmd: string) => {
    navigator.clipboard.writeText(cmd);
    toast.success("Command copied to clipboard");
  };

  const handleReset = () => {
    if (confirm("Reset all commands to defaults? Your customizations will be lost.")) {
      const defaults = filterSupported(DEFAULT_TERMINAL_COMMANDS);
      setCommands(defaults);
      void persistCommands(defaults);
      toast.success("Commands reset to defaults");
    }
  };

  const handleAddCommand = () => {
    if (!newCommand.name.trim() || !newCommand.command.trim()) {
      toast.error("Please enter a name and command");
      return;
    }
    if (!isBackendSupportedTerminalCommand(newCommand.command)) {
      toast.error("Only commands with a safe backend implementation can be added here.");
      return;
    }
    if (isTerminalParameterCommand(newCommand.command) && !canUseParameters) {
      toast.error("Parameter commands need the System Settings and Flight Control permissions.");
      return;
    }
    const cmd: SystemCommand = {
      id: `custom_${Date.now()}`,
      name: newCommand.name,
      description: newCommand.description || "Custom command",
      category: newCommand.category,
      command: newCommand.command,
    };
    const next = [...commands, cmd];
    setCommands(next);
    setNewCommand({ name: "", description: "", category: "system", command: "" });
    setShowAddCommand(false);
    setActiveCategory(newCommand.category);
    void persistCommands(next);
    toast.success(`Command "${cmd.name}" added`);
  };

  const handleDeleteCommand = (id: string) => {
    if (id.startsWith('custom_')) {
      const next = commands.filter(c => c.id !== id);
      setCommands(next);
      if (selectedCommand?.id === id) setSelectedCommand(null);
      void persistCommands(next);
      toast.success("Command deleted");
    } else {
      toast.error("Cannot delete built-in commands");
    }
  };

  const getCategoryIcon = (cat: string) => {
    switch (cat) {
      case 'arming': return <Shield className="h-4 w-4" />;
      case 'flight': return <Navigation className="h-4 w-4" />;
      case 'navigation': return <MapPin className="h-4 w-4" />;
      case 'telemetry': return <Radio className="h-4 w-4" />;
      case 'camera': return <Camera className="h-4 w-4" />;
      case 'video': return <Video className="h-4 w-4" />;
      case 'system': return <Settings className="h-4 w-4" />;
      default: return <Terminal className="h-4 w-4" />;
    }
  };

  const visibleCommands = presetsForUser(commands, canUseParameters);
  // Only categories with commands get a tab (payload included: the gripper presets had no tab).
  const categories = CATEGORY_ORDER.filter((cat) => visibleCommands.some((c) => c.category === cat));
  const filteredCommands = visibleCommands.filter(c => c.category === activeCategory);

  // Show loading
  if (loading) {
    return (
      <div className="h-full flex items-center justify-center p-6 bg-background">
        <div className="flex flex-col items-center gap-4 text-muted-foreground">
          <RefreshCw className="h-8 w-8 animate-spin" />
          <p className="text-sm">Loading commands...</p>
        </div>
      </div>
    );
  }

  // Show permission denied if user doesn't have access
  if (!canRunTerminal) {
    return (
      <div className="h-full flex items-center justify-center p-6 bg-background">
        <div className="flex flex-col items-center gap-4 text-muted-foreground">
          <Lock className="h-12 w-12" />
          <div className="text-center">
            <h3 className="font-semibold text-lg">Access Restricted</h3>
            <p className="text-sm">You don't have permission to access terminal commands.</p>
            <p className="text-xs mt-2">Contact an administrator for access.</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex overflow-hidden bg-background">
      {/* Left - Categories & Command List */}
      <div className="w-80 border-r border-border bg-card/50 flex flex-col shrink-0">
        <div className="p-4 border-b border-border">
          <div className="flex items-center justify-between mb-2">
            <h2 className="font-bold text-lg flex items-center gap-2">
              <Terminal className="h-5 w-5 text-primary" />
              Safe Commands
            </h2>
            <div className="flex gap-1">
              <Button aria-label="Add command" size="sm" variant="default" onClick={() => setShowAddCommand(true)} data-testid="button-add-command">
                <Plus className="h-4 w-4" />
              </Button>
              <Button aria-label="Reset commands to defaults" size="sm" variant="outline" onClick={handleReset} data-testid="button-reset-commands">
                <RefreshCw className="h-4 w-4" />
              </Button>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Curated MAVLink and onboard-Python commands organized by category. Each command's full
            text is shown before execution; click <Play className="inline h-3 w-3" /> to dispatch via the
            connected flight controller. Add your own with <Plus className="inline h-3 w-3" />.
          </p>
          
          {showAddCommand && (
            <div className="mt-3 p-3 bg-muted/30 rounded-lg space-y-2">
              <Input aria-label="Command name" 
                placeholder="Command name"
                value={newCommand.name}
                onChange={(e) => setNewCommand(prev => ({ ...prev, name: e.target.value }))}
                data-testid="input-new-command-name"
              />
              <Input aria-label="Description" 
                placeholder="Description"
                value={newCommand.description}
                onChange={(e) => setNewCommand(prev => ({ ...prev, description: e.target.value }))}
                data-testid="input-new-command-desc"
              />
              <Textarea aria-label="Command" 
                placeholder="mavlink_shell 'your command here'"
                value={newCommand.command}
                onChange={(e) => setNewCommand(prev => ({ ...prev, command: e.target.value }))}
                className="font-mono text-xs min-h-[60px]"
                data-testid="textarea-new-command"
              />
              <div className="flex gap-2">
                <select 
                  className="flex-1 h-8 px-2 text-xs rounded bg-background border border-input"
                  value={newCommand.category}
                  onChange={(e) => setNewCommand(prev => ({ ...prev, category: e.target.value as SystemCommand['category'] }))}
                >
                  <option value="arming">Arming</option>
                  <option value="flight">Flight</option>
                  <option value="navigation">Navigation</option>
                  <option value="payload">Payload</option>
                  <option value="telemetry">Telemetry</option>
                  <option value="camera">Camera</option>
                  <option value="video">Video</option>
                  <option value="system">System</option>
                </select>
                <Button aria-label="Cancel adding command" size="sm" variant="outline" onClick={() => setShowAddCommand(false)}>
                  <X className="h-4 w-4" />
                </Button>
                <Button aria-label="Save command" size="sm" onClick={handleAddCommand} data-testid="button-save-new-command">
                  <Check className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* Category Tabs */}
        <div className="p-2 border-b border-border overflow-x-auto">
          <div className="flex gap-1 min-w-max">
            {categories.map(cat => (
              <Button
                key={cat}
                size="sm"
                variant={activeCategory === cat ? "default" : "ghost"}
                className="text-xs capitalize gap-1"
                onClick={() => setActiveCategory(cat)}
                data-testid={`button-category-${cat}`}
              >
                {getCategoryIcon(cat)}
                {cat}
              </Button>
            ))}
          </div>
        </div>

        {/* Command List */}
        <ScrollArea className="flex-1">
          <div className="p-2 space-y-2">
            {loading ? (
              <div className="flex items-center justify-center py-8 text-muted-foreground">
                <RefreshCw className="h-5 w-5 animate-spin mr-2" />
                Loading commands...
              </div>
            ) : (
            filteredCommands.map(cmd => (
              <Card
                key={cmd.id}
                className={`cursor-pointer transition-colors ${
                  selectedCommand?.id === cmd.id 
                    ? "border-primary bg-primary/10" 
                    : "hover:bg-muted/50"
                }`}
                onClick={() => {
                  setSelectedCommand(cmd);
                  setEditedCommand(cmd);
                  setIsEditing(false);
                }}
                data-testid={`card-command-${cmd.id}`}
              >
                <CardContent className="p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-sm flex items-center gap-1">
                        <button type="button" className="text-left rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-pressed={selectedCommand?.id === cmd.id}>{cmd.name}</button>
                        {cmd.id.startsWith('custom_') && (
                          <Badge variant="outline" className="text-[8px] h-4">Custom</Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground truncate mt-1">
                        {cmd.description}
                      </p>
                    </div>
                    <div className="flex gap-1">
                      {cmd.id.startsWith('custom_') && (
                        <Button aria-label={`Delete ${cmd.name}`} 
                          size="icon" 
                          variant="ghost" 
                          className="h-6 w-6 shrink-0 text-destructive hover:text-destructive"
                          onClick={(e) => { e.stopPropagation(); handleDeleteCommand(cmd.id); }}
                          data-testid={`button-delete-${cmd.id}`}
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      )}
                      <Button aria-label={`Run ${cmd.name}`} 
                        size="icon" 
                        variant="ghost" 
                        className="h-6 w-6 shrink-0"
                        onClick={(e) => { e.stopPropagation(); handleExecute(cmd); }}
                        data-testid={`button-execute-${cmd.id}`}
                      >
                        <Play className="h-3 w-3" />
                      </Button>
                    </div>
                  </div>
                  {cmd.lastExecuted && (
                    <p className="text-[10px] text-muted-foreground mt-2">
                      Last run: {new Date(cmd.lastExecuted).toLocaleString()}
                    </p>
                  )}
                </CardContent>
              </Card>
            ))
            )}
          </div>
        </ScrollArea>
      </div>

      {/* Right - Command Editor */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {selectedCommand ? (
          <>
            <div className="p-4 border-b border-border flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold">{selectedCommand.name}</h2>
                <p className="text-sm text-muted-foreground">{selectedCommand.description}</p>
              </div>
              <div className="flex gap-2">
                {isEditing ? (
                  <>
                    <Button variant="outline" onClick={() => setIsEditing(false)} data-testid="button-cancel-edit">
                      <X className="h-4 w-4 mr-2" />
                      Cancel
                    </Button>
                    <Button onClick={handleSave} data-testid="button-save-command">
                      <Save className="h-4 w-4 mr-2" />
                      Save
                    </Button>
                  </>
                ) : (
                  <>
                    <Button variant="outline" onClick={() => handleCopy(selectedCommand.command)} data-testid="button-copy-command">
                      <Copy className="h-4 w-4 mr-2" />
                      Copy
                    </Button>
                    <Button variant="outline" onClick={() => handleExecute(selectedCommand)} data-testid="button-run-command">
                      <Play className="h-4 w-4 mr-2" />
                      Run
                    </Button>
                    <Button onClick={() => setIsEditing(true)} data-testid="button-edit-command">
                      <Edit className="h-4 w-4 mr-2" />
                      Edit
                    </Button>
                  </>
                )}
              </div>
            </div>

            <div className="flex-1 p-4 overflow-auto space-y-4">
              {/* Command Script */}
              <div className="space-y-2">
                <Label className="flex items-center gap-2">
                  <Terminal className="h-4 w-4" />
                  Command Script
                </Label>
                <Textarea aria-label="Command Script" 
                  value={isEditing ? editedCommand?.command || "" : selectedCommand.command}
                  onChange={(e) => setEditedCommand(prev => prev ? { ...prev, command: e.target.value } : null)}
                  disabled={!isEditing}
                  className="font-mono text-sm min-h-[120px] bg-slate-950 text-emerald-400"
                  data-testid="textarea-command-script"
                />
              </div>

              {/* Parameters */}
              {selectedCommand.parameters && selectedCommand.parameters.length > 0 && (
                <div className="space-y-2">
                  <Label>Parameters</Label>
                  <div className="grid grid-cols-2 gap-3">
                    {(isEditing ? editedCommand?.parameters : selectedCommand.parameters)?.map((param, idx) => (
                      <div key={idx} className="p-3 bg-muted/30 rounded-lg">
                        <Label className="text-xs text-muted-foreground">${param.name}</Label>
                        <Input aria-label={param.name} 
                          value={param.default}
                          onChange={(e) => {
                            if (!editedCommand) return;
                            const newParams = [...(editedCommand.parameters || [])];
                            newParams[idx] = { ...param, default: e.target.value };
                            setEditedCommand({ ...editedCommand, parameters: newParams });
                          }}
                          disabled={!isEditing}
                          className="mt-1 font-mono"
                          data-testid={`input-param-${param.name}`}
                        />
                        <p className="text-[10px] text-muted-foreground mt-1">{param.description}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Description */}
              <div className="space-y-2">
                <Label>Description</Label>
                {isEditing ? (
                  <Input aria-label="Description" 
                    value={editedCommand?.description || ""}
                    onChange={(e) => setEditedCommand(prev => prev ? { ...prev, description: e.target.value } : null)}
                    data-testid="input-command-description"
                  />
                ) : (
                  <p className="text-sm text-muted-foreground p-2 bg-muted/30 rounded">
                    {selectedCommand.description}
                  </p>
                )}
              </div>

              <Separator />

              {/* Execution Log */}
              <div className="space-y-2">
                <Label className="flex items-center gap-2">
                  <Zap className="h-4 w-4" />
                  Recent Executions
                </Label>
                <div className="max-h-40 overflow-auto bg-muted/30 rounded-lg p-2 space-y-1">
                  {executionLog.filter(l => l.command === selectedCommand.command).slice(0, 5).map((log, idx) => (
                    <div key={idx} className="text-xs p-1 bg-background/50 rounded">
                      <div className="flex items-center justify-between">
                        <span className="text-muted-foreground">{new Date(log.timestamp).toLocaleString()}</span>
                        <Badge
                          variant="outline"
                          className={log.status === "failed" ? "text-red-500 border-red-500/30" : "text-emerald-500 border-emerald-500/30"}
                        >
                          {log.status}
                        </Badge>
                      </div>
                      {log.detail && <p className="mt-1 font-mono break-words" data-testid="text-command-result">{log.detail}</p>}
                    </div>
                  ))}
                  {executionLog.filter(l => l.command === selectedCommand.command).length === 0 && (
                    <p className="text-xs text-muted-foreground text-center py-2">No executions recorded</p>
                  )}
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center text-muted-foreground">
            <div className="text-center">
              <Terminal className="h-12 w-12 mx-auto mb-4 opacity-50" />
              <p>Select a command to view details</p>
              <p className="text-xs mt-2">All commands are editable</p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
