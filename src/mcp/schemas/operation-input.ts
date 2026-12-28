import type { z } from "zod";

type FieldNames<F> = F extends readonly (infer K)[] ? K : F;
type OperationInput<T extends { operation: string }, Fields> = {
  [Op in T["operation"]]: T & { operation: Op } & (Op extends keyof Fields
      ? Required<Pick<T, FieldNames<Fields[Op]> & keyof T>>
      : unknown);
}[T["operation"]];

// The SDK advertises a bare object for a top-level discriminated union.
// Keep the object and derive both validation and JSON Schema from the same map.
export function operationInput<
  T extends { operation: string },
  const Fields extends Partial<
    Record<T["operation"], (keyof T & string) | readonly (keyof T & string)[]>
  >,
>(schema: z.ZodType<T>, fields: Fields) {
  return schema
    .superRefine((input, ctx) => {
      const value = fields[input.operation as T["operation"]];
      if (!value) return;
      for (const field of typeof value === "string" ? [value] : value)
        if (input[field as keyof T] === undefined) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: `${field} is required for ${input.operation}`,
          });
        }
    })
    .meta({
      allOf: Object.entries(fields).flatMap(([operation, value]) =>
        (Array.isArray(value) ? value : [value]).map((field) => ({
          if: { properties: { operation: { const: operation } } },
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword
          then: { required: [field] },
        })),
      ),
    }) as z.ZodType<OperationInput<T, Fields>>;
}
