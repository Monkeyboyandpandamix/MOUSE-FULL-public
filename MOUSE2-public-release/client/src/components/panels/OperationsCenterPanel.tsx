// Operations panel: customer, fleet aircraft, pilot, battery and maintenance
// records, plus the optional AI operations brief. Business records only;
// nothing here commands a vehicle.
//
// Each record kind is described once in KINDS (its form fields and how a
// record is summarised); one generic tab, form and card render all of them.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AiAssistantStatus,
  AiOperationsInsight,
  OpsAircraft,
  OpsBattery,
  OpsCustomer,
  OpsMaintenanceRecord,
  OpsPilot,
  OperationsSummary,
} from "@shared/schema";
import { aiApi, operationsApi, settingsApi } from "@/lib/api";
import { reportApiError } from "@/lib/apiErrors";
import { usePermissions } from "@/hooks/usePermissions";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { BatteryCharging, Bot, BriefcaseBusiness, CheckCircle2, Pencil, Plane, ShieldAlert, Sparkles, Trash2 } from "lucide-react";

type RecordKind = "customers" | "aircraft" | "pilots" | "batteries" | "maintenance";
type AnyRecord = OpsCustomer | OpsAircraft | OpsPilot | OpsBattery | OpsMaintenanceRecord;
type FormValues = Record<string, string>;
type Option = { value: string; label: string };

interface Lookups {
  aircraft: OpsAircraft[];
  batteries: OpsBattery[];
}

interface FieldSpec {
  name: string;
  label: string;
  type?: "text" | "email" | "tel" | "number" | "date" | "textarea" | "select";
  required?: boolean;
  defaultValue?: string;
  /** Fixed choices, or choices that depend on other records and the form. */
  options?: Option[] | ((lookups: Lookups, values: FormValues) => Option[]);
}

interface KindSpec {
  kind: RecordKind;
  tab: string;
  singular: string;
  title: string;
  description: string;
  fields: FieldSpec[];
  heading: (record: any, lookups: Lookups) => { title: string; subtitle: string; status: string };
  details: (record: any, lookups: Lookups) => string[];
}

const options = (...values: string[]): Option[] =>
  values.map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1).replace(/-/g, " ") }));

const aircraftName = (lookups: Lookups, id?: string | null) => lookups.aircraft.find((entry) => entry.id === id)?.name;
const batteryLabel = (lookups: Lookups, id?: string | null) => lookups.batteries.find((entry) => entry.id === id)?.label;
const NOT_SET = "Not set";

const KINDS: KindSpec[] = [
  {
    kind: "customers",
    tab: "Customers",
    singular: "Customer",
    title: "Customers",
    description: "Client contacts, status and intake notes.",
    fields: [
      { name: "name", label: "Name", required: true },
      { name: "email", label: "Email", type: "email" },
      { name: "phone", label: "Phone", type: "tel" },
      { name: "company", label: "Company" },
      { name: "status", label: "Status", type: "select", options: options("lead", "active", "vip", "archived"), defaultValue: "lead" },
      { name: "address", label: "Address" },
      { name: "notes", label: "Notes", type: "textarea" },
    ],
    heading: (r: OpsCustomer) => ({ title: r.name, subtitle: r.company || "No company", status: r.status }),
    details: (r: OpsCustomer) => [r.email || "No email", r.phone || "No phone", r.address || "No address"],
  },
  {
    kind: "aircraft",
    tab: "Fleet",
    singular: "Aircraft",
    title: "Fleet",
    description: "Aircraft inventory, flight hours and inspections.",
    fields: [
      { name: "name", label: "Name", required: true },
      { name: "manufacturer", label: "Manufacturer", required: true },
      { name: "model", label: "Model", required: true },
      { name: "serialNumber", label: "Serial number" },
      { name: "status", label: "Status", type: "select", options: options("active", "maintenance", "retired"), defaultValue: "active" },
      { name: "flightHours", label: "Flight hours", type: "number", defaultValue: "0" },
      { name: "lastInspectionAt", label: "Last inspection", type: "date" },
      { name: "notes", label: "Notes", type: "textarea" },
    ],
    heading: (r: OpsAircraft) => ({ title: r.name, subtitle: `${r.manufacturer} ${r.model}`, status: r.status }),
    details: (r: OpsAircraft) => [
      `Serial: ${r.serialNumber || NOT_SET}`,
      `Flight hours: ${r.flightHours}`,
      `Last inspection: ${r.lastInspectionAt || NOT_SET}`,
    ],
  },
  {
    kind: "pilots",
    tab: "Pilots",
    singular: "Pilot",
    title: "Pilots",
    description: "Pilot contacts and certificate expiry.",
    fields: [
      { name: "name", label: "Name", required: true },
      { name: "email", label: "Email", type: "email" },
      { name: "phone", label: "Phone", type: "tel" },
      { name: "certificationType", label: "Certificate type", required: true, defaultValue: "Part 107" },
      { name: "certificationId", label: "Certificate number" },
      { name: "certificationExpiresAt", label: "Certificate expires", type: "date" },
      { name: "status", label: "Status", type: "select", options: options("active", "currency-watch", "inactive"), defaultValue: "active" },
      { name: "notes", label: "Notes", type: "textarea" },
    ],
    heading: (r: OpsPilot) => ({ title: r.name, subtitle: r.certificationType, status: r.status }),
    details: (r: OpsPilot) => [
      r.email || "No email",
      r.phone || "No phone",
      `Certificate: ${r.certificationId || NOT_SET}`,
      `Expires: ${r.certificationExpiresAt || NOT_SET}`,
    ],
  },
  {
    kind: "batteries",
    tab: "Batteries",
    singular: "Battery",
    title: "Batteries",
    description: "Pack health, cycles and assigned aircraft.",
    fields: [
      { name: "label", label: "Label", required: true },
      {
        name: "aircraftId",
        label: "Assigned aircraft",
        type: "select",
        options: (lookups) => [{ value: "", label: "Unassigned" }, ...lookups.aircraft.map((a) => ({ value: a.id, label: a.name }))],
      },
      { name: "serialNumber", label: "Serial number" },
      { name: "cycleCount", label: "Cycles", type: "number", defaultValue: "0" },
      { name: "healthPercent", label: "Health (%)", type: "number", defaultValue: "100" },
      { name: "status", label: "Status", type: "select", options: options("ready", "charging", "service", "retired"), defaultValue: "ready" },
      { name: "notes", label: "Notes", type: "textarea" },
    ],
    heading: (r: OpsBattery, lookups) => ({ title: r.label, subtitle: aircraftName(lookups, r.aircraftId) || "Unassigned", status: r.status }),
    details: (r: OpsBattery) => [`Health: ${r.healthPercent}%`, `Cycles: ${r.cycleCount}`, `Serial: ${r.serialNumber || NOT_SET}`],
  },
  {
    kind: "maintenance",
    tab: "Maintenance",
    singular: "Maintenance item",
    title: "Maintenance",
    description: "Service work on aircraft and batteries. Items past their due date count as due.",
    fields: [
      { name: "entityType", label: "Applies to", type: "select", options: options("aircraft", "battery"), defaultValue: "aircraft" },
      {
        name: "entityId",
        label: "Item",
        type: "select",
        required: true,
        options: (lookups, values) =>
          values.entityType === "battery"
            ? lookups.batteries.map((b) => ({ value: b.id, label: b.label }))
            : lookups.aircraft.map((a) => ({ value: a.id, label: a.name })),
      },
      { name: "title", label: "Work", required: true },
      { name: "status", label: "Status", type: "select", options: options("scheduled", "due", "completed"), defaultValue: "scheduled" },
      { name: "priority", label: "Priority", type: "select", options: options("low", "medium", "high"), defaultValue: "medium" },
      { name: "dueDate", label: "Due date", type: "date" },
      { name: "cost", label: "Cost", type: "number" },
      { name: "notes", label: "Notes", type: "textarea" },
    ],
    heading: (r: OpsMaintenanceRecord, lookups) => ({
      title: r.title,
      subtitle:
        (r.entityType === "aircraft" ? aircraftName(lookups, r.entityId) : batteryLabel(lookups, r.entityId)) ||
        `Deleted ${r.entityType}`,
      status: r.status,
    }),
    details: (r: OpsMaintenanceRecord) => [
      `Due: ${r.dueDate || NOT_SET} · Priority: ${r.priority}`,
      r.completedAt ? `Completed: ${new Date(r.completedAt).toLocaleDateString()}` : "",
      r.cost != null ? `Cost: ${r.cost}` : "",
    ].filter(Boolean),
  },
];

const QUERY_KEYS: Record<RecordKind, string[]> = {
  customers: ["/api/ops/customers"],
  aircraft: ["/api/ops/aircraft"],
  pilots: ["/api/ops/pilots"],
  batteries: ["/api/ops/batteries"],
  maintenance: ["/api/ops/maintenance"],
};

const EMPTY_SUMMARY: OperationsSummary = {
  customerCount: 0,
  activeAircraft: 0,
  readyBatteries: 0,
  dueMaintenance: 0,
  missionCount: 0,
  completedFlightSessions: 0,
  totalFlightHours: 0,
};

const DEFAULT_AI = { enabled: false, provider: "ollama", baseUrl: "http://127.0.0.1:11434", model: "llama3.1:8b-instruct-q4_K_M", temperature: "0.3" };

function initialValues(spec: KindSpec, record?: AnyRecord): FormValues {
  return Object.fromEntries(
    spec.fields.map((field) => {
      const value = record ? (record as Record<string, unknown>)[field.name] : undefined;
      return [field.name, value == null ? field.defaultValue ?? "" : String(value)];
    }),
  );
}

/** Form strings to the API body: numbers parsed, empty optional fields sent as null. */
function toPayload(spec: KindSpec, values: FormValues): Record<string, unknown> {
  return Object.fromEntries(
    spec.fields.map((field) => {
      const raw = (values[field.name] ?? "").trim();
      if (field.type === "number") return [field.name, raw === "" ? (field.defaultValue != null ? Number(field.defaultValue) : null) : Number(raw)];
      return [field.name, raw === "" && !field.required ? null : raw];
    }),
  );
}

function RecordForm({
  spec,
  record,
  lookups,
  open,
  onOpenChange,
}: {
  spec: KindSpec;
  record?: AnyRecord;
  lookups: Lookups;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<FormValues>(() => initialValues(spec, record));
  useEffect(() => {
    if (open) setValues(initialValues(spec, record));
  }, [open, spec, record]);

  const save = useMutation({
    mutationFn: () => {
      const api = operationsApi[spec.kind] as { create: (d: any) => Promise<unknown>; update: (id: string, d: any) => Promise<unknown> };
      const payload = toPayload(spec, values);
      return record ? api.update(record.id, payload) : api.create(payload);
    },
    onSuccess: async () => {
      toast.success(record ? `${spec.singular} updated` : `${spec.singular} added`);
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: ["/api/ops"] });
    },
    onError: (error) => reportApiError(error, `Failed to save ${spec.singular.toLowerCase()}`),
  });

  const missingRequired = spec.fields.some((field) => field.required && !(values[field.name] ?? "").trim());
  const set = (name: string, value: string) =>
    setValues((current) => ({ ...current, [name]: value, ...(name === "entityType" ? { entityId: "" } : {}) }));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{record ? `Edit ${spec.singular.toLowerCase()}` : `New ${spec.singular.toLowerCase()}`}</DialogTitle>
          <DialogDescription>{spec.description}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          {spec.fields.map((field) => {
            const inputId = `ops-${spec.kind}-${field.name}`;
            const label = `${field.label}${field.required ? " *" : ""}`;
            const value = values[field.name] ?? "";
            let control: ReactNode;
            if (field.type === "textarea") {
              control = <Textarea id={inputId} value={value} onChange={(e) => set(field.name, e.target.value)} />;
            } else if (field.type === "select") {
              const choices = typeof field.options === "function" ? field.options(lookups, values) : field.options ?? [];
              // Radix Select cannot hold "" as an item value; "none" stands for it.
              control = (
                <Select value={value || "none"} onValueChange={(next) => set(field.name, next === "none" ? "" : next)}>
                  <SelectTrigger id={inputId}>
                    <SelectValue placeholder="Choose" />
                  </SelectTrigger>
                  <SelectContent>
                    {!field.required && !choices.some((c) => c.value === "") && <SelectItem value="none">None</SelectItem>}
                    {choices.map((choice) => (
                      <SelectItem key={choice.value || "none"} value={choice.value || "none"}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              );
            } else {
              control = (
                <Input
                  id={inputId}
                  type={field.type ?? "text"}
                  inputMode={field.type === "number" ? "decimal" : undefined}
                  value={value}
                  onChange={(e) => set(field.name, e.target.value)}
                />
              );
            }
            return (
              <div key={field.name} className="space-y-1">
                <Label htmlFor={inputId}>{label}</Label>
                {control}
              </div>
            );
          })}
        </div>
        <DialogFooter>
          <Button onClick={() => save.mutate()} disabled={missingRequired || save.isPending}>
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RecordsTab({ spec, records, lookups, canEdit }: { spec: KindSpec; records: AnyRecord[]; lookups: Lookups; canEdit: boolean }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<AnyRecord | undefined>();
  const [formOpen, setFormOpen] = useState(false);
  const [deleting, setDeleting] = useState<AnyRecord | null>(null);

  const remove = useMutation({
    mutationFn: (id: string) => operationsApi[spec.kind].remove(id),
    onSuccess: async () => {
      toast.success(`${spec.singular} deleted`);
      await queryClient.invalidateQueries({ queryKey: ["/api/ops"] });
    },
    onError: (error) => reportApiError(error, `Failed to delete ${spec.singular.toLowerCase()}`),
  });
  const complete = useMutation({
    mutationFn: (id: string) => operationsApi.maintenance.update(id, { status: "completed", completedAt: new Date().toISOString() }),
    onSuccess: async () => {
      toast.success("Maintenance marked complete");
      await queryClient.invalidateQueries({ queryKey: ["/api/ops"] });
    },
    onError: (error) => reportApiError(error, "Failed to update maintenance"),
  });

  const openForm = (record?: AnyRecord) => {
    setEditing(record);
    setFormOpen(true);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold">{spec.title}</h2>
          <p className="text-sm text-muted-foreground">{spec.description}</p>
        </div>
        {canEdit && <Button onClick={() => openForm()}>Add {spec.singular.toLowerCase()}</Button>}
      </div>

      {records.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          No {spec.title.toLowerCase()} recorded yet.
        </p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {records.map((record) => {
            const heading = spec.heading(record, lookups);
            const due = spec.kind === "maintenance" && heading.status === "due";
            return (
              <Card key={record.id}>
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <CardTitle className="text-base">{heading.title}</CardTitle>
                      <CardDescription>{heading.subtitle}</CardDescription>
                    </div>
                    <Badge variant={due ? "destructive" : "secondary"}>{heading.status.replace(/-/g, " ")}</Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-1 text-sm">
                  {spec.details(record, lookups).map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                  {"notes" in record && record.notes && <p className="text-muted-foreground">{record.notes}</p>}
                  {canEdit && (
                    <div className="flex flex-wrap gap-1 pt-2">
                      <Button variant="ghost" size="sm" onClick={() => openForm(record)}>
                        <Pencil className="mr-1 h-4 w-4" /> Edit
                      </Button>
                      {spec.kind === "maintenance" && heading.status !== "completed" && (
                        <Button variant="ghost" size="sm" onClick={() => complete.mutate(record.id)} disabled={complete.isPending}>
                          <CheckCircle2 className="mr-1 h-4 w-4" /> Mark complete
                        </Button>
                      )}
                      <Button variant="ghost" size="sm" className="text-destructive" onClick={() => setDeleting(record)}>
                        <Trash2 className="mr-1 h-4 w-4" /> Delete
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {canEdit && <RecordForm spec={spec} record={editing} lookups={lookups} open={formOpen} onOpenChange={setFormOpen} />}
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {spec.singular.toLowerCase()}?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting ? spec.heading(deleting, lookups).title : ""} will be removed. This cannot be undone.
              {spec.kind === "aircraft" ? " Batteries assigned to it become unassigned." : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleting) remove.mutate(deleting.id);
                setDeleting(null);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function AiBriefCard({ canEdit }: { canEdit: boolean }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(DEFAULT_AI);
  const [insight, setInsight] = useState<AiOperationsInsight | null>(null);

  const { data: status } = useQuery({ queryKey: ["/api/ai/status"], queryFn: () => aiApi.getStatus() });
  // Reading settings needs System Settings, the same permission as changing them.
  const { data: settings } = useQuery({
    queryKey: ["/api/settings/ai"],
    queryFn: () => settingsApi.listByCategory("ai"),
    enabled: canEdit,
  });

  useEffect(() => {
    if (!settings) return;
    const value = new Map(settings.map((row) => [row.key, row.value]));
    setDraft({
      enabled: String(value.get("ai_enabled") ?? "false") === "true",
      provider: String(value.get("ai_provider") || DEFAULT_AI.provider),
      baseUrl: String(value.get("ai_base_url") || DEFAULT_AI.baseUrl),
      model: String(value.get("ai_model") || DEFAULT_AI.model),
      temperature: String(value.get("ai_temperature") || DEFAULT_AI.temperature),
    });
  }, [settings]);

  const saveSettings = useMutation({
    mutationFn: () =>
      Promise.all(
        (
          [
            ["ai_enabled", String(draft.enabled)],
            ["ai_provider", draft.provider],
            ["ai_base_url", draft.baseUrl.trim()],
            ["ai_model", draft.model.trim()],
            ["ai_temperature", draft.temperature],
          ] as const
        ).map(([key, value]) => settingsApi.upsert({ key, value, category: "ai" })),
      ),
    onSuccess: async () => {
      toast.success("AI settings saved");
      await queryClient.invalidateQueries({ queryKey: ["/api/settings/ai"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/ai/status"] });
    },
    onError: (error) => reportApiError(error, "Failed to save AI settings"),
  });
  const generate = useMutation({
    mutationFn: () => aiApi.generateOperationsBrief(),
    onSuccess: (result) => {
      setInsight(result);
      toast.success("AI brief generated");
    },
    onError: (error) => reportApiError(error, "Failed to generate AI brief"),
  });

  const current: AiAssistantStatus | undefined = status;
  const text = (name: "provider" | "baseUrl" | "model" | "temperature", label: string) => (
    <div className="space-y-1">
      <Label htmlFor={`ops-ai-${name}`}>{label}</Label>
      <Input id={`ops-ai-${name}`} value={draft[name]} onChange={(e) => setDraft((d) => ({ ...d, [name]: e.target.value }))} />
    </div>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Bot className="h-5 w-5 text-primary" aria-hidden="true" />
          AI operations brief (optional)
        </CardTitle>
        <CardDescription>
          A short readiness summary written by a local Ollama model from the counts and names above. Customer and pilot contact details are not
          sent. Off until enabled here.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={current?.status === "online" ? "default" : "secondary"}>{current?.status ?? "unknown"}</Badge>
          {current?.configuredModel && <Badge variant="outline">{current.configuredModel}</Badge>}
          {current?.status === "online" && (
            <Badge variant={current.modelAvailable ? "default" : "secondary"}>{current.modelAvailable ? "model installed" : "model not installed"}</Badge>
          )}
        </div>
        {current?.error && current.status !== "disabled" && <p className="text-sm text-muted-foreground">{current.error}</p>}

        {canEdit && (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
            <div className="space-y-1">
              <Label htmlFor="ops-ai-enabled">Brief</Label>
              <Select value={draft.enabled ? "true" : "false"} onValueChange={(value) => setDraft((d) => ({ ...d, enabled: value === "true" }))}>
                <SelectTrigger id="ops-ai-enabled">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="true">Enabled</SelectItem>
                  <SelectItem value="false">Disabled</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {text("provider", "Provider")}
            {text("baseUrl", "Server URL")}
            {text("model", "Model")}
            {text("temperature", "Temperature")}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          {canEdit && (
            <Button variant="outline" onClick={() => saveSettings.mutate()} disabled={saveSettings.isPending}>
              Save AI settings
            </Button>
          )}
          {canEdit && (
            <Button onClick={() => generate.mutate()} disabled={generate.isPending || current?.status !== "online"}>
              <Sparkles className="mr-2 h-4 w-4" aria-hidden="true" />
              {generate.isPending ? "Generating…" : "Generate brief"}
            </Button>
          )}
        </div>

        {insight && (
          <div className="space-y-2 rounded-lg border border-border p-4">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium">Latest brief</p>
              <p className="text-xs text-muted-foreground">{new Date(insight.generatedAt).toLocaleString()}</p>
            </div>
            <pre className="whitespace-pre-wrap text-sm text-muted-foreground">{insight.narrative}</pre>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function OperationsCenterPanel() {
  const { hasPermission } = usePermissions();
  const canEdit = hasPermission("system_settings");

  const { data: summary = EMPTY_SUMMARY } = useQuery({ queryKey: ["/api/ops", "summary"], queryFn: () => operationsApi.getSummary() });
  const lists = {
    customers: useQuery({ queryKey: ["/api/ops", ...QUERY_KEYS.customers], queryFn: () => operationsApi.customers.list() }).data ?? [],
    aircraft: useQuery({ queryKey: ["/api/ops", ...QUERY_KEYS.aircraft], queryFn: () => operationsApi.aircraft.list() }).data ?? [],
    pilots: useQuery({ queryKey: ["/api/ops", ...QUERY_KEYS.pilots], queryFn: () => operationsApi.pilots.list() }).data ?? [],
    batteries: useQuery({ queryKey: ["/api/ops", ...QUERY_KEYS.batteries], queryFn: () => operationsApi.batteries.list() }).data ?? [],
    maintenance: useQuery({ queryKey: ["/api/ops", ...QUERY_KEYS.maintenance], queryFn: () => operationsApi.maintenance.list() }).data ?? [],
  } satisfies Record<RecordKind, AnyRecord[]>;
  const lookups = useMemo<Lookups>(() => ({ aircraft: lists.aircraft, batteries: lists.batteries }), [lists.aircraft, lists.batteries]);

  const stats: Array<{ label: string; value: number; icon: ReactNode }> = [
    { label: "Customers", value: summary.customerCount, icon: <BriefcaseBusiness className="h-5 w-5 text-primary" aria-hidden="true" /> },
    { label: "Active aircraft", value: summary.activeAircraft, icon: <Plane className="h-5 w-5 text-primary" aria-hidden="true" /> },
    { label: "Ready batteries", value: summary.readyBatteries, icon: <BatteryCharging className="h-5 w-5 text-primary" aria-hidden="true" /> },
    { label: "Maintenance due", value: summary.dueMaintenance, icon: <ShieldAlert className="h-5 w-5 text-destructive" aria-hidden="true" /> },
    { label: "Missions", value: summary.missionCount, icon: null },
    { label: "Completed flights", value: summary.completedFlightSessions, icon: null },
    { label: "Logged flight hours", value: summary.totalFlightHours, icon: null },
  ];

  return (
    <div className="h-full overflow-auto bg-background p-4 sm:p-6">
      <div className="mx-auto flex max-w-7xl flex-col gap-6">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold">Operations</h1>
          <p className="text-sm text-muted-foreground">
            Customer, fleet, pilot, battery and maintenance records.{canEdit ? "" : " Read-only: changing records needs System Settings."}
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
          {stats.map((stat) => (
            <Card key={stat.label}>
              <CardHeader className="p-4">
                <CardDescription>{stat.label}</CardDescription>
                <CardTitle className="flex items-center gap-2 text-2xl">
                  {stat.icon}
                  {stat.value}
                </CardTitle>
              </CardHeader>
            </Card>
          ))}
        </div>

        <Tabs defaultValue="customers" className="space-y-4">
          <TabsList className="flex h-auto flex-wrap">
            {KINDS.map((spec) => (
              <TabsTrigger key={spec.kind} value={spec.kind}>
                {spec.tab}
              </TabsTrigger>
            ))}
          </TabsList>
          {KINDS.map((spec) => (
            <TabsContent key={spec.kind} value={spec.kind}>
              <RecordsTab spec={spec} records={lists[spec.kind]} lookups={lookups} canEdit={canEdit} />
            </TabsContent>
          ))}
        </Tabs>

        <AiBriefCard canEdit={canEdit} />
      </div>
    </div>
  );
}
