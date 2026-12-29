export interface Employee {
  id: string
  name: string
  email: string
  department: string
  status: 'active' | 'inactive' | 'on-leave'
  avatar: string
  assignedRole?: string
  previousRole?: string
  isRemediated?: boolean
}

export interface RoleHierarchyRow {
  ROLE_ID?: string
  ROLE_NAME: string
  ROLE_CODE: string
  ROLE_TYPE?: string
  ROLE_CATEGORY?: string
  RELATIONSHIP_TYPE?: string
  ASSIGNED_ROLE_ID?: string
  ASSIGNED_ROLE_NAME?: string
  ASSIGNED_ROLE_CODE?: string
  EFFECTIVE_ROLE_TYPE?: string
  HIERARCHY_PATH?: string | string[]
  CYCLE_DETECTED?: boolean | string
  PRIVILEGE_CODE?: string
  PRIVILEGE_NAME?: string
  EMPLOYEE_LOGIN?: string
  EMPLOYEE_LOGINS?: string[]
}

export interface Role {
  id: string
  name: string
  /** Exact source role metadata from Oracle, when supplied by the source data. */
  roleCode?: string
  roleId?: string
  roleType?: string
  roleCategory?: string
  relationshipType?: string
  originalRoleName?: string
  originalRoleCode?: string
  originalRoleId?: string
  originalRoleType?: string
  hierarchyRows?: RoleHierarchyRow[]
  employeeCount: number
  licenseUsed: number
  licenseTotal: number
  employees: Employee[]
  allPrivileges?: string[]   // All privilege codes from Excel data (real, not simulated)
  isRemediated?: boolean
  remediationNote?: string
}

export interface Privilege {
  id: string
  name: string
  description: string
  costPerUser: number
  totalCost: number
  usageCount: number
  usageLimit: number
  risk: 'high' | 'medium' | 'low'
  roles: Role[]
}

export interface Service {
  id: string
  name: string
  sku?: string
  vendor: string
  icon: string
  color: string
  bgGradient: string
  totalCost: number
  licenseCount: number
  billableQuantity?: number
  billingUnits?: number
  minimumQuantity?: number
  metric?: string
  unitCost?: number
  overageCost?: number
  privilegeCount: number
  overProvisioned: number
  subscribedQuantity?: number
  privileges: Privilege[]
}

export interface ParseResult {
  services: Service[]
  processedAt?: string
}
