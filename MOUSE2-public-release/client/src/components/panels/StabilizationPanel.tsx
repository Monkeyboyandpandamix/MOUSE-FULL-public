import { Wind } from "lucide-react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useAppState } from "@/contexts/AppStateContext";
import { WindEnvelopeSupervisorCard } from "./WindEnvelopeSupervisorCard";

/**
 * Stabilization. The flight controller stabilizes the vehicle; the
 * wind-envelope supervisor (server-side, scripts/stabilization_supervisor.py)
 * steps in only when the vehicle runs out of lean in strong wind.
 *
 * The browser ML/auto stabilizer laws that used to be shown here were display
 * only (STAB-1) and were removed by owner decision on 2026-12-08. On real
 * vehicles the supervisor is advisory unless MOUSE_ENABLE_EXPERIMENTAL_ACTUATION
 * is set on the server.
 */
export function StabilizationPanel() {
  const { selectedDrone } = useAppState();
  return (
    <div className="flex-1 flex flex-col bg-background overflow-hidden" data-testid="stabilization-panel">
      <div className="p-3 border-b border-border flex items-center gap-2">
        <Wind className="h-5 w-5 text-primary" aria-hidden="true" />
        <h2 className="text-sm font-semibold">Stabilization</h2>
      </div>
      <ScrollArea className="flex-1">
        <div className="p-3 space-y-3">
          <p className="text-xs text-muted-foreground">
            The flight controller stabilizes the vehicle. The wind-envelope supervisor watches lean and throttle and,
            when the vehicle runs out of authority in strong wind, holds it a step lower or lands it. On real vehicles it
            only advises unless the server enables experimental actuation.
          </p>
          <WindEnvelopeSupervisorCard
            drone={selectedDrone ? { id: selectedDrone.id, connectionString: selectedDrone.connectionString } : null}
          />
        </div>
      </ScrollArea>
    </div>
  );
}
