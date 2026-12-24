import type { RegisterModel } from "./useRegister";

export type RegisterView = {
  model: RegisterModel;
  button: (title: string, action: () => void, quiet?: boolean, disabled?: boolean) => React.ReactNode;
};

export type ScanView = RegisterView & {
  scannerPanel: (onRead: (value: string) => Promise<void>) => React.ReactNode;
};
