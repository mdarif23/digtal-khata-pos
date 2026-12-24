"use client";

import { useBn } from "../locale";
import { label as t } from "@/lib/labels";
import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Labeled text input with built-in error and hint wiring.
 * Forwards all input props (including ref from react-hook-form register).
 */
export function TextField({
  id,
  label,
  error,
  hint,
  className,
  type = "text",
  ...inputProps
}: {
  id: string;
  label: string;
  error?: string;
  hint?: string;
  className?: string;
} & React.InputHTMLAttributes<HTMLInputElement>) {
  const [show, toggle] = useState(false);
  const bn = useBn();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;

  return (
    <div className={className}>
      <label htmlFor={id} className="block text-sm font-medium text-slate-700">
        {t(bn, label)}
      </label>
      <div className="relative">
        <input
          id={id}
          type={type === "password" && show ? "text" : type}
          aria-invalid={error ? true : undefined}
          aria-describedby={cn(error && errorId, !error && hint && hintId)}
          className={cn(
            "mt-1.5 block w-full rounded-lg border bg-white px-3 py-2 text-sm text-slate-900 min-h-11 shadow-sm transition placeholder:text-slate-400",
            error
              ? "border-red-400 focus:outline-red-600"
              : "border-slate-300 focus:outline-indigo-600",
            type === "password" && "pr-12",
            "focus:outline-2 focus:outline-offset-1",
          )}
          {...inputProps}
        />
        {type === "password" && (
          <button
            className="absolute inset-y-0 right-0 w-11 grid place-items-center"
            type="button"
            aria-label={
              (bn ? "পাসওয়ার্ড দেখান" : "Show password") + " · " + t(bn, label)
            }
            aria-pressed={show}
            onClick={() => toggle(!show)}
          >
            {show ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
        )}
      </div>
      {error ? (
        <p
          role="alert"
          id={errorId}
          className="mt-1.5 text-xs font-medium text-red-600"
        >
          {t(bn, error)}
        </p>
      ) : hint ? (
        <p id={hintId} className="mt-1.5 text-xs text-slate-500">
          {t(bn, hint)}
        </p>
      ) : null}
    </div>
  );
}
