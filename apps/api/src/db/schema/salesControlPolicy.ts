export type DiscountLimit = { percent?: number | undefined; amount?: number | undefined };

export type DiscountPolicy = {
  version: 1;
  defaultLimit?: DiscountLimit | undefined;
  roles?: Record<string, DiscountLimit> | undefined;
  products?: Record<string, DiscountLimit> | undefined;
  categories?: Record<string, DiscountLimit> | undefined;
};

export type RefundPolicy = {
  version: 1;
  returnWindowDays?: number | undefined;
  approvalAmount?: number | undefined;
  methodChanges?: "allow" | "approval" | "block" | undefined;
};
