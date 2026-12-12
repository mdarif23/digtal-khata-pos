import { Controller, type Control } from "react-hook-form";
import type { BatchSchemaTypeInput, BatchSchemaTypeOutput } from "../../schemas/batch.schema";
import { useId, useState } from "react";
import { format, isValid, parseISO } from "date-fns";
import { CalendarDays } from "lucide-react";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";

interface BatchDatePickerProps {
  name: "manufacturedDate" | "expiryDate";
  control: Control<BatchSchemaTypeInput, unknown, BatchSchemaTypeOutput>;
  label: string;
  required: boolean;
}
export function BatchDatePicker({ name, control, label, required }: BatchDatePickerProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => {
        const parsed = /^\d{4}-\d{2}-\d{2}$/.test(field.value) ? parseISO(field.value) : undefined;
        const selected = parsed && isValid(parsed) ? parsed : undefined;
        const today = new Date();
        const year = today.getFullYear();
        return (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={id}>{label}{!required && " (optional)"}</FieldLabel>
            <div className="flex gap-2">
              <Input
                {...field}
                id={id}
                placeholder="YYYY-MM-DD"
                aria-required={required}
                aria-invalid={fieldState.invalid}
              />
              <Popover open={open} onOpenChange={setOpen}>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label={`Choose ${label.toLowerCase()} from calendar`}
                    >
                      <CalendarDays />
                    </Button>
                  }
                />
                <PopoverContent className="w-auto overflow-hidden p-0" align="start">
                  <Calendar
                    mode="single"
                    selected={selected}
                    defaultMonth={selected ?? today}
                    startMonth={new Date(Math.min(year - 100, selected?.getFullYear() ?? year), 0)}
                    endMonth={new Date(Math.max(year + 25, selected?.getFullYear() ?? year), 11)}
                    captionLayout="dropdown"
                    onSelect={(date) => {
                      field.onChange(date ? format(date, "yyyy-MM-dd") : "");
                      setOpen(false);
                    }}
                  />
                </PopoverContent>
              </Popover>
            </div>
            {fieldState.error && <FieldError>{fieldState.error.message}</FieldError>}
          </Field>
        );
      }}
    />
  );
}
