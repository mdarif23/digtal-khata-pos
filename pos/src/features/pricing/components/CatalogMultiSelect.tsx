import { Label } from "@/components/ui/label";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from "@/components/ui/combobox";

interface CatalogOption {
  id: number;
  label: string;
}

export function CatalogMultiSelect({
  label,
  placeholder,
  emptyMessage,
  options,
  selectedIds,
  onChange,
  disabled,
  maxSelections,
}: {
  label: string;
  placeholder: string;
  emptyMessage: string;
  options: CatalogOption[];
  selectedIds: number[];
  onChange: (ids: number[]) => void;
  disabled: boolean;
  maxSelections: number;
}) {
  const anchor = useComboboxAnchor();
  const selectedOptions = options.filter((option) =>
    selectedIds.includes(option.id),
  );

  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <Combobox
        multiple
        autoHighlight
        disabled={disabled}
        items={options}
        value={selectedOptions}
        onValueChange={(selected: CatalogOption[]) =>
          onChange(selected.map((option) => option.id))
        }
        itemToStringValue={(option) => option.label}
      >
        <ComboboxChips ref={anchor} className="w-full bg-background">
          <ComboboxValue>
            {(values: CatalogOption[]) => (
              <>
                {values.map((option) => (
                  <ComboboxChip key={option.id}>{option.label}</ComboboxChip>
                ))}
                <ComboboxChipsInput
                  aria-label={label}
                  placeholder={values.length > 0 ? "Add another..." : placeholder}
                />
              </>
            )}
          </ComboboxValue>
        </ComboboxChips>
        <ComboboxContent anchor={anchor}>
          <ComboboxEmpty>{emptyMessage}</ComboboxEmpty>
          <ComboboxList>
            {(option) => (
              <ComboboxItem
                key={option.id}
                value={option}
                disabled={
                  selectedIds.length >= maxSelections &&
                  !selectedIds.includes(option.id)
                }
              >
                {option.label}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      <p className="text-xs text-muted-foreground">
        {selectedIds.length} selected
      </p>
    </div>
  );
}
