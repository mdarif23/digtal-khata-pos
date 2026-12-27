import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Field, FieldLabel, FieldError } from "@/components/ui/field.js";
import { Controller } from "react-hook-form";
import { SelectOptionsProps } from "../../product.types";
export const SelectOptions = ({
  options,
  label,
  form,
  name,
}: SelectOptionsProps) => {
  const required = name === "trackingType" || name === "unitId";
  const items =
    name === "productType" ||
    name === "status" ||
    required
      ? options
      : [{ label: `Select ${label}`, value: null }, ...options];
  return (
    <Controller
      name={name}
      control={form.control}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor={field.name}>
            {label}
            {required && <span aria-hidden="true" className="text-destructive">*</span>}
          </FieldLabel>

          <Select
            items={items}
            name={field.name}
            value={field.value}
            onValueChange={field.onChange}
          >
            <SelectTrigger
              id={field.name}
              aria-required={required}
              aria-invalid={fieldState.invalid}
              className="w-full"
            >
              <SelectValue
                placeholder={
                  required
                    ? `Select ${label}`
                    : ""
                }
              />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {items.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          {fieldState.invalid && <FieldError errors={[fieldState.error]} />}
        </Field>
      )}
    />
  );
};
