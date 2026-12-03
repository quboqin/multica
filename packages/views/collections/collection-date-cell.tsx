"use client";

import { useState } from "react";
import { AlarmClock } from "@multica/ui/icons";
import type { CollectionDateReminder } from "@multica/core/collections";
import { dateOnlyToLocalDate, toDateOnly } from "@multica/core/issues/date";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import { Switch } from "@multica/ui/components/ui/switch";
import { LazyCalendar } from "@multica/ui/components/ui/lazy-calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@multica/ui/components/ui/popover";
import { useT } from "../i18n";

export function CollectionDateCell({ value, reminder, label, open, onOpenChange, onSave, className }: {
  value?: string;
  reminder?: CollectionDateReminder;
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (value: string | null, reminder: CollectionDateReminder | null) => Promise<unknown>;
  className?: string;
}) {
  const { t } = useT("issues");
  const [date, setDate] = useState(value ?? "");
  const [month, setMonth] = useState(date ? dateOnlyToLocalDate(date) : new Date());
  const [enabled, setEnabled] = useState(!!reminder);
  const [days, setDays] = useState(reminder?.days_before ?? 0);
  const [time, setTime] = useState(reminder?.time ?? "09:00");
  const [zone, setZone] = useState(reminder?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changeOpen = (next: boolean) => {
    if (pending) return;
    if (next) {
      setMonth(value ? dateOnlyToLocalDate(value) : new Date());
      setDate(value ?? ""); setEnabled(!!reminder); setDays(reminder?.days_before ?? 0);
      setTime(reminder?.time ?? "09:00"); setZone(reminder?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone); setError(null);
    }
    onOpenChange(next);
  };
  const save = async () => {
    setPending(true); setError(null);
    try {
      await onSave(date || null, date && enabled ? { days_before: days, time, timezone: zone } : null);
      onOpenChange(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(false); }
  };
  return <Popover open={open} onOpenChange={changeOpen}>
    <PopoverTrigger render={<button type="button" aria-label={label} className={className} />}>
      <span className="min-w-0 flex-1 tabular-nums">{value || "—"}</span>
      {reminder && <AlarmClock className="size-3.5 shrink-0 text-primary" aria-label={t(($) => $.cortex_table.date_reminder)} />}
    </PopoverTrigger>
    <PopoverContent align="start" className="max-h-(--available-height) w-80 overflow-y-auto p-0" aria-label={label}>
      <form aria-busy={pending} onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="space-y-2 p-3">
          <Label htmlFor="cell-date">{t(($) => $.cortex_table.date_value)}</Label>
          <Input id="cell-date" type="date" value={date} disabled={pending} onChange={(e) => { setDate(e.target.value); if (e.target.value) setMonth(dateOnlyToLocalDate(e.target.value)); if (!e.target.value) setEnabled(false); }} />
          <LazyCalendar month={month} onMonthChange={setMonth} mode="single" selected={date ? dateOnlyToLocalDate(date) : undefined} onSelect={(day) => {setDate(day ? toDateOnly(day) : ""); if (!day) setEnabled(false);}} disabled={pending} />
          <div className="flex items-center justify-between">
            <Label htmlFor="cell-reminder">{t(($) => $.cortex_table.date_reminder)}</Label>
            <Switch id="cell-reminder" checked={enabled} disabled={!date || pending} onCheckedChange={setEnabled} />
          </div>
          {enabled && <>
            <p className="text-caption text-muted-foreground">{t(($) => $.cortex_table.reminder_audience)}</p>
            <Label htmlFor="cell-reminder-days">{t(($) => $.cortex_table.reminder_days)}</Label>
            <Input id="cell-reminder-days" type="number" min={0} max={365} step={1} required disabled={pending} value={days} onChange={(e) => setDays(Number(e.target.value))} />
            <Label htmlFor="cell-reminder-time">{t(($) => $.cortex_table.reminder_time)}</Label>
            <Input id="cell-reminder-time" type="time" required disabled={pending} value={time} onChange={(e) => setTime(e.target.value)} />
            <Label htmlFor="cell-reminder-zone">{t(($) => $.cortex_table.reminder_zone)}</Label>
            <Input id="cell-reminder-zone" required disabled={pending} value={zone} onChange={(e) => setZone(e.target.value)} />
          </>}
          {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t p-3">
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => changeOpen(false)}>{t(($) => $.cortex_table.cancel)}</Button>
          <Button type="submit" size="sm" disabled={pending}>{t(($) => $.cortex_table.save)}</Button>
        </div>
      </form>
    </PopoverContent>
  </Popover>;
}
