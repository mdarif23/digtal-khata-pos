import { lazy } from "react";
import { RequirePermission } from "@/components/common/PermissionGuard";
import { RequireMode } from "@/components/common/ModeGuard";

const Register = lazy(() => import("./pages/PosPage"));
const PaymentIntentReturn = lazy(() => import("./pages/PaymentIntentReturn")
  .then(module => ({ default: module.PaymentIntentReturn })));

export const checkoutRoute = {
  path: "/",
  element: (
    <RequirePermission permission="pos.view">
      <RequireMode modes={["physical_only", "omnichannel"]}>
        <Register />
      </RequireMode>
    </RequirePermission>
  ),
};

// Public gateway return. Payment verification stays on the API.
export const paymentReturnRoute = {
  path: "/payment/return",
  element: <PaymentIntentReturn />,
};
