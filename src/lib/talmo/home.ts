/** ログイン後の遷移先(役割別) */
export function homePathFor(role: string): string {
  switch (role) {
    case "employee":
      return "/talmo/employee";
    case "manager":
      return "/talmo/manager";
    case "payroll":
      return "/talmo/payroll";
    default:
      return "/dashboard";
  }
}
