/**
 * Tenant Admin Service Layer
 * Comprehensive business logic for all tenant-admin features
 */

import { db, sql as SQL, SqlClient, tryBlock } from "@/lib/sql-client";
import { randomUUID, createHash } from "crypto";
import type {
  Department,
  DepartmentCreateRequest,
  DepartmentUpdateRequest,
  Role,
  RoleCreateRequest,
  RoleUpdateRequest,
  Employee,
  EmployeeCreateRequest,
  EmployeeUpdateRequest,
  AccessAccount,
  ApprovalFlow,
  ApprovalRequest,
  ApprovalStatus,
  ApprovalAction,
  Workflow,
  Module,
  FeatureFlag,
  Integration,
  IntegrationType,
  APIKey,
  AuditLog,
  AuditAction as AuditActionType,
  TenantSlug,
  ResourceId,
  UserId,
} from "./types";

/**
 * Department Service
 */
export class DepartmentService {
  constructor(private sql: SqlClient = SQL) {}

  async create(tenantSlug: TenantSlug, req: DepartmentCreateRequest): Promise<Department> {
    const id = randomUUID() as ResourceId;
    const now = new Date();

    await this.sql`
      insert into admin_departments (id, tenant_slug, name, description, parent_department_id, cost_center, manager_id, created_at, updated_at)
      values (${id}, ${tenantSlug}, ${req.name}, ${req.description || null}, ${req.parentDepartmentId || null}, ${req.costCenter || null}, ${req.manager || null}, ${now}, ${now})
    `;

    return this.getById(tenantSlug, id as ResourceId) as Promise<Department>;
  }

  async getAll(tenantSlug: TenantSlug): Promise<Department[]> {
    return this.sql`
      select * from admin_departments
      where tenant_slug = ${tenantSlug}
      order by name asc
    `;
  }

  async getById(tenantSlug: TenantSlug, id: ResourceId): Promise<Department | null> {
    const results = await this.sql`
      select * from admin_departments
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
    return results[0] || null;
  }

  async update(tenantSlug: TenantSlug, id: ResourceId, req: DepartmentUpdateRequest): Promise<Department> {
    const columnMap: Record<string, string> = {
      name: "name",
      description: "description",
      parentDepartmentId: "parent_department_id",
      budget: "budget",
      costCenter: "cost_center",
      manager: "manager_id",
    };
    const updates: Record<string, any> = { ...req, updated_at: new Date() };
    
    const setClauses = Object.entries(updates)
      .map(([k, v], i) => `${columnMap[k] || k} = $${i + 1}`)
      .join(", ");

    const values = Object.values(updates);
    await db.query(
      `update admin_departments set ${setClauses} where id = $${values.length + 1} and tenant_slug = $${values.length + 2}`,
      [...values, id, tenantSlug]
    );

    return this.getById(tenantSlug, id) as Promise<Department>;
  }

  async delete(tenantSlug: TenantSlug, id: ResourceId): Promise<void> {
    await this.sql`delete from admin_departments where id = ${id} and tenant_slug = ${tenantSlug}`;
  }

  async getHierarchy(tenantSlug: TenantSlug): Promise<Department[]> {
    // Returns departments in hierarchical order
    return this.sql`
      with recursive dept_tree as (
        select * from admin_departments
        where tenant_slug = ${tenantSlug} and parent_department_id is null
        union all
        select d.* from admin_departments d
        join dept_tree dt on d.parent_department_id = dt.id
      )
      select * from dept_tree order by parent_department_id nulls first, name
    `;
  }
}

/**
 * Role Builder Service
 */
export class RoleService {
  constructor(private sql: SqlClient = SQL) {}

  async create(tenantSlug: TenantSlug, req: RoleCreateRequest): Promise<Role> {
    const id = randomUUID() as ResourceId;
    const now = new Date();

    await this.sql`
      insert into admin_roles (id, tenant_slug, name, scope, permissions, description, created_at, updated_at)
      values (${id}, ${tenantSlug}, ${req.name}, ${req.scope}, ${req.permissions}, ${req.description || null}, ${now}, ${now})
    `;

    return this.getById(tenantSlug, id as ResourceId) as Promise<Role>;
  }

  async getAll(tenantSlug: TenantSlug): Promise<Role[]> {
    return this.sql`select * from admin_roles where tenant_slug = ${tenantSlug} order by name asc`;
  }

  async getById(tenantSlug: TenantSlug, id: ResourceId): Promise<Role | null> {
    const results = await this.sql`select * from admin_roles where id = ${id} and tenant_slug = ${tenantSlug}`;
    return results[0] || null;
  }

  async update(tenantSlug: TenantSlug, id: ResourceId, req: RoleUpdateRequest): Promise<Role> {
    const columnMap: Record<string, string> = {
      name: "name",
      permissions: "permissions",
      description: "description",
    };
    const updates: any = { ...req, updated_at: new Date() };
    if (req.permissions) {
      updates.permissions = req.permissions;
    }

    const setClauses = Object.entries(updates)
      .map(([k], i) => `${columnMap[k] || k} = $${i + 1}`)
      .join(", ");

    const values = Object.values(updates);
    await db.query(
      `update admin_roles set ${setClauses} where id = $${values.length + 1} and tenant_slug = $${values.length + 2}`,
      [...values, id, tenantSlug]
    );

    return this.getById(tenantSlug, id) as Promise<Role>;
  }

  async delete(tenantSlug: TenantSlug, id: ResourceId): Promise<void> {
    await this.sql`delete from admin_roles where id = ${id} and tenant_slug = ${tenantSlug}`;
  }

  async assignToUser(tenantSlug: TenantSlug, userId: UserId, roleId: ResourceId, scope: string = "tenant"): Promise<void> {
    await this.sql`
      insert into admin_user_roles (id, tenant_slug, user_id, role_id, scope, created_at)
      values (${randomUUID()}, ${tenantSlug}, ${userId}, ${roleId}, ${scope}, ${new Date()})
      on conflict (user_id, role_id) do update set scope = ${scope}
    `;
  }
}

/**
 * Employee Service
 */
export class EmployeeService {
  constructor(private sql: SqlClient = SQL) {}

  async create(tenantSlug: TenantSlug, req: EmployeeCreateRequest): Promise<Employee> {
    const id = randomUUID() as ResourceId;
    const now = new Date();

    await this.sql`
      insert into admin_employees (id, tenant_slug, name, email, department_id, reporting_manager_id, phone, job_title, hire_date, status, created_at, updated_at)
      values (${id}, ${tenantSlug}, ${req.name}, ${req.email}, ${req.departmentId}, ${req.reportingManagerId || null}, ${req.phone || null}, ${req.jobTitle || null}, ${req.hireDate || null}, 'active', ${now}, ${now})
    `;

    return this.getById(tenantSlug, id as ResourceId) as Promise<Employee>;
  }

  async getAll(tenantSlug: TenantSlug, departmentId?: ResourceId): Promise<Employee[]> {
    if (departmentId) {
      return await this.sql`select * from admin_employees where tenant_slug = ${tenantSlug} and department_id = ${departmentId} order by name`;
    }
    return await this.sql`select * from admin_employees where tenant_slug = ${tenantSlug} order by name`;
  }

  async getById(tenantSlug: TenantSlug, id: ResourceId): Promise<Employee | null> {
    const results = await this.sql`select * from admin_employees where id = ${id} and tenant_slug = ${tenantSlug}`;
    return results[0] || null;
  }

  async update(tenantSlug: TenantSlug, id: ResourceId, req: EmployeeUpdateRequest): Promise<Employee> {
    const columnMap: Record<string, string> = {
      name: "name",
      departmentId: "department_id",
      reportingManagerId: "reporting_manager_id",
      jobTitle: "job_title",
      status: "status",
    };
    const updates = { ...req, updated_at: new Date() };
    
    const setClauses = Object.entries(updates)
      .map(([k], i) => `${columnMap[k] || k} = $${i + 1}`)
      .join(", ");

    const values = Object.values(updates);
    await db.query(
      `update admin_employees set ${setClauses} where id = $${values.length + 1} and tenant_slug = $${values.length + 2}`,
      [...values, id, tenantSlug]
    );

    return this.getById(tenantSlug, id) as Promise<Employee>;
  }

  async delete(tenantSlug: TenantSlug, id: ResourceId): Promise<void> {
    await this.sql`delete from admin_employees where id = ${id} and tenant_slug = ${tenantSlug}`;
  }

  async getTeam(tenantSlug: TenantSlug, managerId: UserId): Promise<Employee[]> {
    return this.sql`
      select * from admin_employees
      where tenant_slug = ${tenantSlug} and reporting_manager_id = ${managerId}
      order by name
    `;
  }
}

/**
 * Access Control Service
 */
export class AccessControlService {
  constructor(private sql: SqlClient = SQL) {}

  async getForRole(tenantSlug: TenantSlug, roleId: ResourceId): Promise<AccessAccount | null> {
    const results = await this.sql`
      select * from admin_access_controls
      where tenant_slug = ${tenantSlug} and role_id = ${roleId}
    `;
    return results[0] || null;
  }

  async updateModuleAccess(tenantSlug: TenantSlug, roleId: ResourceId, moduleAccess: any[]): Promise<void> {
    await this.sql`
      update admin_access_controls
      set module_access = ${JSON.stringify(moduleAccess)}, updated_at = ${new Date()}
      where tenant_slug = ${tenantSlug} and role_id = ${roleId}
    `;
  }

  async grantTemporaryAccess(
    tenantSlug: TenantSlug,
    grantedTo: UserId,
    moduleKey: string,
    permissions: string[],
    expiresAt: Date,
    justification: string,
    approvedBy: UserId
  ): Promise<ResourceId> {
    const id = randomUUID() as ResourceId;
    await this.sql`
      insert into admin_temporary_access (id, tenant_slug, granted_to, module_key, permissions, expires_at, justification, approved_by, created_at)
      values (${id}, ${tenantSlug}, ${grantedTo}, ${moduleKey}, ${JSON.stringify(permissions)}, ${expiresAt}, ${justification}, ${approvedBy}, ${new Date()})
    `;
    return id;
  }

  async revokeTemporaryAccess(tenantSlug: TenantSlug, accessId: string): Promise<void> {
    await this.sql`
      delete from admin_temporary_access
      where id = ${accessId} and tenant_slug = ${tenantSlug}
    `;
  }

  async getActiveTemporaryAccess(tenantSlug: TenantSlug, userId: UserId): Promise<any[]> {
    return this.sql`
      select * from admin_temporary_access
      where tenant_slug = ${tenantSlug} and granted_to = ${userId} and expires_at > now()
      order by expires_at asc
    `;
  }

  async getAll(tenantSlug: TenantSlug): Promise<AccessAccount[]> {
    return this.sql`
      select * from admin_access_controls
      where tenant_slug = ${tenantSlug}
      order by role_id asc
    `;
  }

  async getUserAccess(tenantSlug: TenantSlug, userId: UserId): Promise<AccessAccount[]> {
    return this.sql`
      select ac.* from admin_access_controls ac
      join admin_user_roles ur on ac.role_id = ur.role_id
      where ac.tenant_slug = ${tenantSlug} and ur.user_id = ${userId}
      order by ac.role_id asc
    `;
  }

  async revokeAccess(tenantSlug: TenantSlug, accessId: ResourceId): Promise<void> {
    await this.sql`
      delete from admin_access_controls
      where id = ${accessId} and tenant_slug = ${tenantSlug}
    `;
  }
}

/**
 * Approval Flow Service
 */
export class ApprovalFlowService {
  constructor(private sql: SqlClient = SQL) {}

  async createFlow(tenantSlug: TenantSlug, flowName: string, flowType: string, steps: any[]): Promise<ResourceId> {
    const id = randomUUID() as ResourceId;
    const now = new Date();

    await this.sql`
      insert into admin_approval_flows (id, tenant_slug, name, type, steps, is_active, created_at, updated_at)
      values (${id}, ${tenantSlug}, ${flowName}, ${flowType}, ${JSON.stringify(steps)}, true, ${now}, ${now})
    `;

    return id;
  }

  async createRequest(
    tenantSlug: TenantSlug,
    flowId: ResourceId,
    flowType: string,
    requesterId: UserId,
    subjectId: ResourceId
  ): Promise<ApprovalRequest> {
    const id = randomUUID() as ResourceId;
    const now = new Date();

    await this.sql`
      insert into admin_approval_requests (id, tenant_slug, flow_id, flow_type, requester_id, subject_id, status, current_step_index, history, created_at, updated_at)
      values (${id}, ${tenantSlug}, ${flowId}, ${flowType}, ${requesterId}, ${subjectId}, 'pending', 0, '[]', ${now}, ${now})
    `;

    return {
      id,
      tenantSlug,
      flowId,
      flowType,
      requesterId,
      subjectId,
      status: "pending" as ApprovalStatus,
      currentStepIndex: 0,
      history: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  async approveRequest(
    tenantSlug: TenantSlug,
    requestId: ResourceId,
    approvalAction: ApprovalAction,
    actionBy: UserId,
    comment?: string
  ): Promise<void> {
    const now = new Date();
    
    // Get current request
    const requests = await this.sql`
      select * from admin_approval_requests
      where id = ${requestId} and tenant_slug = ${tenantSlug}
    `;

    if (requests.length === 0) throw new Error("Request not found");

    const request = requests[0];
    const history = Array.isArray(request.history) ? request.history : [];
    
    history.push({
      stepId: `step-${request.current_step_index}`,
      actionBy,
      action: approvalAction,
      timestamp: now,
      comment,
    });

    let newStatus: ApprovalStatus = "pending";
    if (approvalAction === "approve") {
      newStatus = "approved";
    } else if (approvalAction === "reject") {
      newStatus = "rejected";
    }

    await this.sql`
      update admin_approval_requests
      set status = ${newStatus}, history = ${JSON.stringify(history)}, updated_at = ${now}
      where id = ${requestId} and tenant_slug = ${tenantSlug}
    `;
  }

  async getAll(tenantSlug: TenantSlug): Promise<ApprovalFlow[]> {
    return this.sql`
      select * from admin_approval_flows
      where tenant_slug = ${tenantSlug}
      order by created_at desc
    `;
  }

  async getById(tenantSlug: TenantSlug, id: ResourceId): Promise<ApprovalFlow | null> {
    const results = await this.sql`
      select * from admin_approval_flows
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
    return results[0] || null;
  }

  async updateFlow(tenantSlug: TenantSlug, id: ResourceId, updates: Partial<{ name: string; description: string; steps: any[]; isActive: boolean }>): Promise<ApprovalFlow> {
    const now = new Date();
    const existing = await this.getById(tenantSlug, id);
    if (!existing) {
      throw new Error("Approval flow not found");
    }

    await this.sql`
      update admin_approval_flows
      set name = ${updates.name ?? existing.name},
          steps = ${updates.steps ? JSON.stringify(updates.steps) : existing.steps},
          is_active = ${updates.isActive ?? existing.isActive},
          updated_at = ${now}
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;

    const updated = await this.getById(tenantSlug, id);
    return updated!;
  }

  async delete(tenantSlug: TenantSlug, id: ResourceId): Promise<void> {
    await this.sql`
      delete from admin_approval_flows
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
  }

  async getRequestById(tenantSlug: TenantSlug, id: ResourceId): Promise<ApprovalRequest | null> {
    const results = await this.sql`
      select * from admin_approval_requests
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
    return results[0] || null;
  }

  async deleteRequest(tenantSlug: TenantSlug, id: ResourceId): Promise<void> {
    await this.sql`
      delete from admin_approval_requests
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
  }
}

/**
 * Workflow Service
 */
export class WorkflowService {
  constructor(private sql: SqlClient = SQL) {}

  async createWorkflow(tenantSlug: TenantSlug, workflow: Workflow): Promise<ResourceId> {
    const id = randomUUID() as ResourceId;
    const now = new Date();

    await this.sql`
      insert into admin_workflows (id, tenant_slug, name, type, trigger, steps, status, is_active, description, created_at, updated_at)
      values (${id}, ${tenantSlug}, ${workflow.name}, ${workflow.type}, ${workflow.trigger}, ${JSON.stringify(workflow.steps)}, ${workflow.status}, ${workflow.isActive}, ${workflow.description || null}, ${now}, ${now})
    `;

    return id;
  }

  async executeWorkflow(tenantSlug: TenantSlug, workflowId: ResourceId, triggeredBy: UserId): Promise<string> {
    const executionId = randomUUID();
    const now = new Date();

    const [workflow] = await this.sql`
      select * from admin_workflows where id = ${workflowId} and tenant_slug = ${tenantSlug} limit 1
    ` as any[];
    if (!workflow) throw new Error("Workflow not found");
    const steps: any[] = typeof workflow.steps === "string" ? JSON.parse(workflow.steps) : (workflow.steps ?? []);

    await this.sql`
      insert into admin_workflow_executions (id, tenant_slug, workflow_id, triggered_by, current_step_id, status, execution_history, created_at, updated_at)
      values (${executionId}, ${tenantSlug}, ${workflowId}, ${triggeredBy}, '', 'running', '[]', ${now}, ${now})
    `;

    // Walk the step chain: order-first, then nextStepId, else array order.
    // Steps whose action type maps to an automation connector run for real;
    // declarative steps are recorded without side effects.
    const { KNOWN_ACTION_TYPES, handleAutomationAction } = await import("@/lib/automation/connectors");
    const history: any[] = [];
    const visited = new Set<string>();
    let finalStatus: "completed" | "failed" = "completed";

    const ordered = [...steps].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    let cursor: any = ordered[0];
    while (cursor) {
      const key = String(cursor.id ?? cursor.name);
      if (visited.has(key)) break; // cycle guard
      visited.add(key);

      await this.sql`
        update admin_workflow_executions set current_step_id = ${key}, updated_at = ${new Date()}
        where id = ${executionId}
      `;

      const record: any = { stepId: key, name: cursor.name, startedAt: new Date().toISOString() };
      const actionType = cursor.action?.type;
      if (actionType && KNOWN_ACTION_TYPES.has(actionType)) {
        const result = await handleAutomationAction({
          tenant_slug: tenantSlug,
          action_type: actionType,
          action_payload: { params: cursor.action?.params ?? {} },
        } as any);
        record.status = result.status;
        if (result.status === "failed") {
          record.error = result.error;
          finalStatus = "failed";
        }
      } else {
        record.status = "completed";
      }
      record.finishedAt = new Date().toISOString();
      history.push(record);

      await this.sql`
        update admin_workflow_executions set execution_history = ${JSON.stringify(history)}, updated_at = ${new Date()}
        where id = ${executionId}
      `;
      if (finalStatus === "failed") break;

      cursor = cursor.nextStepId
        ? ordered.find((s) => String(s.id) === String(cursor.nextStepId))
        : ordered[ordered.indexOf(cursor) + 1];
    }

    await this.sql`
      update admin_workflow_executions
      set status = ${finalStatus}, current_step_id = '', updated_at = ${new Date()}
      where id = ${executionId} and tenant_slug = ${tenantSlug}
    `;

    return executionId;
  }

  async completeWorkflow(tenantSlug: TenantSlug, executionId: string, status: "completed" | "failed"): Promise<void> {
    await this.sql`
      update admin_workflow_executions
      set status = ${status}, updated_at = ${new Date()}
      where id = ${executionId} and tenant_slug = ${tenantSlug}
    `;
  }

  async list(tenantSlug: TenantSlug, options: {
    page?: number;
    limit?: number;
    sort?: string;
    order?: 'asc' | 'desc';
    filters?: Record<string, any>;
  }): Promise<Workflow[]> {
    const { page = 1, limit = 50, order = 'desc', filters = {} } = options;
    const allowedSorts = ['created_at', 'name', 'type', 'status', 'is_active', 'updated_at'];
    const sort = allowedSorts.includes(options.sort || '') ? options.sort : 'created_at';
    const offset = (page - 1) * limit;

    const conditions: string[] = [`tenant_slug = $1`];
    const params: any[] = [tenantSlug];
    let paramIdx = 2;

    if (filters.type) {
      conditions.push(`type = $${paramIdx++}`);
      params.push(filters.type);
    }
    if (filters.status !== undefined) {
      conditions.push(`status = $${paramIdx++}`);
      params.push(filters.status);
    }
    if (filters.isActive !== undefined) {
      conditions.push(`is_active = $${paramIdx++}`);
      params.push(filters.isActive);
    }

    params.push(limit, offset);
    const query = `select * from admin_workflows where ${conditions.join(' and ')} order by ${sort} ${order} limit $${paramIdx++} offset $${paramIdx++}`;

    const result = await db.query<any>(query, params);
    return result.rows;
  }

  async create(tenantSlug: TenantSlug, workflow: Partial<Workflow>): Promise<Workflow> {
    const id = randomUUID() as ResourceId;
    const now = new Date();
    
    const fullWorkflow: Workflow = {
      id,
      tenantSlug,
      name: workflow.name!,
      type: workflow.type!,
      trigger: workflow.trigger ?? 'manual',
      steps: workflow.steps ?? [],
      status: 'draft',
      description: workflow.description,
      isActive: workflow.isActive ?? false,
      createdAt: now,
      updatedAt: now,
      createdBy: workflow.createdBy,
      updatedBy: workflow.updatedBy,
    };

    await this.sql`
      insert into admin_workflows (id, tenant_slug, name, type, trigger, steps, status, is_active, description, created_at, updated_at, created_by, updated_by)
      values (${id}, ${tenantSlug}, ${fullWorkflow.name}, ${fullWorkflow.type}, ${fullWorkflow.trigger}, ${JSON.stringify(fullWorkflow.steps)}, ${fullWorkflow.status}, ${fullWorkflow.isActive}, ${fullWorkflow.description || null}, ${now}, ${now}, ${fullWorkflow.createdBy || null}, ${fullWorkflow.updatedBy || null})
    `;

    return fullWorkflow;
  }

  async getById(tenantSlug: TenantSlug, id: ResourceId): Promise<Workflow | null> {
    const results = await this.sql`
      select * from admin_workflows
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
    return results[0] || null;
  }

  async update(tenantSlug: TenantSlug, id: ResourceId, updates: Partial<Workflow>): Promise<Workflow> {
    const now = new Date();
    
    await this.sql`
      update admin_workflows
      set name = ${updates.name}, steps = ${JSON.stringify(updates.steps || [])}, is_active = ${updates.isActive}, description = ${updates.description || null}, updated_at = ${now}, updated_by = ${updates.updatedBy}
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;

    const updated = await this.getById(tenantSlug, id);
    return updated!;
  }

  async delete(tenantSlug: TenantSlug, id: ResourceId): Promise<void> {
    await this.sql`
      delete from admin_workflows
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
  }

  async duplicate(tenantSlug: TenantSlug, id: ResourceId): Promise<Workflow> {
    const original = await this.getById(tenantSlug, id);
    if (!original) {
      throw new Error("Workflow not found");
    }

    const newId = randomUUID() as ResourceId;
    const now = new Date();
    const duplicated: Workflow = {
      ...original,
      id: newId,
      name: `${original.name} (Copy)`,
      status: "draft",
      isActive: false,
      createdAt: now,
      updatedAt: now,
      createdBy: undefined,
      updatedBy: undefined,
    };

    await this.sql`
      insert into admin_workflows (id, tenant_slug, name, type, trigger, steps, status, is_active, description, created_at, updated_at, created_by, updated_by)
      values (${duplicated.id}, ${tenantSlug}, ${duplicated.name}, ${duplicated.type}, ${duplicated.trigger}, ${JSON.stringify(duplicated.steps)}, ${duplicated.status}, ${duplicated.isActive}, ${duplicated.description || null}, ${now}, ${now}, null, null)
    `;

    return duplicated;
  }
}

/**
 * Module Registry Service
 */
export class ModuleService {
  constructor(private sql: SqlClient = SQL) {}

  async getAll(tenantSlug: TenantSlug): Promise<Module[]> {
    return this.sql`select * from admin_modules where tenant_slug = ${tenantSlug} order by name`;
  }

  async getEnabled(tenantSlug: TenantSlug): Promise<Module[]> {
    return this.sql`select * from admin_modules where tenant_slug = ${tenantSlug} and enabled = true order by name`;
  }

  async toggleModule(tenantSlug: TenantSlug, moduleId: ResourceId, enabled: boolean): Promise<void> {
    await this.sql`
      update admin_modules
      set enabled = ${enabled}, updated_at = ${new Date()}
      where id = ${moduleId} and tenant_slug = ${tenantSlug}
    `;
  }

  async setFeatureFlag(tenantSlug: TenantSlug, moduleId: ResourceId, flag: FeatureFlag): Promise<void> {
    // Implementation depends on your feature flag storage strategy
    await this.sql`
      update admin_modules
      set feature_flags = jsonb_set(feature_flags, ${`{${flag.key}}`}, ${JSON.stringify(flag)})
      where id = ${moduleId} and tenant_slug = ${tenantSlug}
    `;
  }

  async create(tenantSlug: TenantSlug, module: Partial<Module>): Promise<Module> {
    const id = randomUUID() as ResourceId;
    const now = new Date();
    
    const fullModule: Module = {
      id,
      tenantSlug,
      key: module.key!,
      name: module.name!,
      description: module.description,
      enabled: module.enabled ?? true,
      regions: module.regions,
      branches: module.branches,
      featureFlags: module.featureFlags ?? [],
      requiredModules: module.requiredModules,
      createdAt: now,
      updatedAt: now,
      createdBy: module.createdBy,
      updatedBy: module.updatedBy,
    };

    await this.sql`
      insert into admin_modules (id, tenant_slug, key, name, description, enabled, regions, branches, feature_flags, required_modules, created_at, updated_at, created_by, updated_by)
      values (${id}, ${tenantSlug}, ${fullModule.key}, ${fullModule.name}, ${fullModule.description || null}, ${fullModule.enabled}, ${JSON.stringify(fullModule.regions || [])}, ${JSON.stringify(fullModule.branches || [])}, ${JSON.stringify(fullModule.featureFlags)}, ${JSON.stringify(fullModule.requiredModules || [])}, ${now}, ${now}, ${fullModule.createdBy || null}, ${fullModule.updatedBy || null})
    `;

    return fullModule;
  }
}

/**
 * Integration Service
 */
export class IntegrationService {
  constructor(private sql: SqlClient = SQL) {}

  async getAll(tenantSlug: TenantSlug): Promise<Integration[]> {
    return this.sql`
      select * from admin_integrations
      where tenant_slug = ${tenantSlug}
      order by created_at desc
    `;
  }

  async getById(tenantSlug: TenantSlug, id: ResourceId): Promise<Integration | null> {
    const results = await this.sql`
      select * from admin_integrations
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
    return results[0] || null;
  }

  async create(tenantSlug: TenantSlug, data: Partial<Integration>, createdBy?: UserId): Promise<Integration> {
    const id = randomUUID() as ResourceId;
    const now = new Date();

    const integration: Integration = {
      id,
      tenantSlug,
      name: data.name!,
      type: data.type as IntegrationType,
      status: data.status || "pending",
      provider: data.provider,
      config: data.config || {},
      webhookUrl: data.webhookUrl,
      events: data.events || [],
      createdAt: now,
      updatedAt: now,
      createdBy,
    };

    await this.sql`
      insert into admin_integrations (id, tenant_slug, name, type, status, provider, config, webhook_url, events, created_at, updated_at, created_by)
      values (${id}, ${tenantSlug}, ${integration.name}, ${integration.type}, ${integration.status}, ${integration.provider || null}, ${JSON.stringify(integration.config)}, ${integration.webhookUrl || null}, ${(integration.events || []) as any}, ${now}, ${now}, ${createdBy || null})
    `;

    return integration;
  }

  async update(tenantSlug: TenantSlug, id: ResourceId, updates: Partial<Integration>): Promise<Integration | null> {
    const existing = await this.getById(tenantSlug, id);
    if (!existing) return null;

    await this.sql`
      update admin_integrations
      set name = ${updates.name ?? existing.name},
          status = ${updates.status ?? existing.status},
          provider = ${updates.provider ?? existing.provider},
          config = ${updates.config ? JSON.stringify(updates.config) : JSON.stringify(existing.config)},
          webhook_url = ${updates.webhookUrl ?? existing.webhookUrl ?? (existing as any).webhook_url},
          events = ${(updates.events ?? existing.events ?? []) as any},
          updated_at = ${new Date()}
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;

    return this.getById(tenantSlug, id);
  }

  async delete(tenantSlug: TenantSlug, id: ResourceId): Promise<void> {
    await this.sql`
      delete from admin_integrations
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
  }
}

/**
 * API Key Service
 */
export class APIKeyService {
  constructor(private sql: SqlClient = SQL) {}

  private sha256(value: string): string {
    return createHash("sha256").update(value).digest("hex");
  }

  /** Public shape — never includes raw or hashed key material. */
  private toPublic(row: any): any {
    const { key, secret, key_hash, secret_hash, ...rest } = row;
    return { ...rest, keyPrefix: row.key_prefix ?? (typeof key === "string" ? key.slice(0, 12) : null) };
  }

  async getAll(tenantSlug: TenantSlug): Promise<any[]> {
    const rows = (await this.sql`
      select * from admin_api_keys
      where tenant_slug = ${tenantSlug}
      order by created_at desc
    `) as any[];
    return rows.map((r) => this.toPublic(r));
  }

  async getById(tenantSlug: TenantSlug, id: ResourceId): Promise<any | null> {
    const results = (await this.sql`
      select * from admin_api_keys
      where id = ${id} and tenant_slug = ${tenantSlug}
    `) as any[];
    return results[0] ? this.toPublic(results[0]) : null;
  }

  /**
   * Creates a key and returns it with the raw `key`/`secret` populated —
   * this is the ONLY time raw material leaves the server. At rest only
   * sha256 hashes and a 12-char display prefix are stored.
   */
  async create(tenantSlug: TenantSlug, data: Partial<APIKey>, createdBy?: UserId): Promise<APIKey> {
    const id = randomUUID() as ResourceId;
    const now = new Date();
    const rawKey = data.key || `sk_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const rawSecret = data.secret || `wh_${randomUUID().replace(/-/g, "")}`;

    await this.sql`
      insert into admin_api_keys (id, tenant_slug, name, key, secret, key_hash, key_prefix, secret_hash, permissions, rate_limit, expires_at, created_at, created_by)
      values (${id}, ${tenantSlug}, ${data.name!}, ${null}, ${null}, ${this.sha256(rawKey)}, ${rawKey.slice(0, 12)}, ${this.sha256(rawSecret)}, ${JSON.stringify(data.permissions || [])}, ${data.rateLimit || null}, ${data.expiresAt || null}, ${now}, ${createdBy || null})
    `;

    return {
      id,
      tenantSlug,
      name: data.name!,
      key: rawKey,
      secret: rawSecret,
      keyPrefix: rawKey.slice(0, 12),
      permissions: data.permissions || [],
      rateLimit: data.rateLimit,
      expiresAt: data.expiresAt,
      createdAt: now,
      updatedAt: now,
      createdBy,
    } as APIKey;
  }

  async revoke(tenantSlug: TenantSlug, id: ResourceId): Promise<void> {
    await this.sql`
      update admin_api_keys set revoked_at = now()
      where id = ${id} and tenant_slug = ${tenantSlug} and revoked_at is null
    `;
  }

  async delete(tenantSlug: TenantSlug, id: ResourceId): Promise<void> {
    await this.sql`
      delete from admin_api_keys
      where id = ${id} and tenant_slug = ${tenantSlug}
    `;
  }

  /**
   * Authenticate a raw API key against a tenant. Returns the key row on
   * success (updates last_used_at), null otherwise.
   */
  async authenticate(tenantSlug: TenantSlug, rawKey: string): Promise<{ id: string; permissions: any[] } | null> {
    const rows = (await this.sql`
      select id, permissions, expires_at, revoked_at from admin_api_keys
      where tenant_slug = ${tenantSlug} and key_hash = ${this.sha256(rawKey)}
      limit 1
    `) as any[];
    const row = rows[0];
    if (!row || row.revoked_at) return null;
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
    try {
await tryBlock(async () => {
      await this.sql`update admin_api_keys set last_used_at = now() where id = ${row.id}`;
    
});
} catch {
      // last_used_at stamping must not fail authentication
    }
    return { id: row.id, permissions: row.permissions || [] };
  }
}

/**
 * Audit Service
 */
export class AuditService {
  constructor(private sql: SqlClient = SQL) {}

  async log(
    tenantSlug: TenantSlug,
    userId: UserId,
    action: AuditActionType,
    resource: string,
    resourceId: ResourceId,
    changes?: Record<string, any>,
    ipAddress?: string
  ): Promise<void> {
    const id = randomUUID();
    const now = new Date();

    await this.sql`
      insert into admin_audit_logs (id, tenant_slug, user_id, action, resource, resource_id, changes, ip_address, created_at)
      values (${id}, ${tenantSlug}, ${userId}, ${action}, ${resource}, ${resourceId}, ${changes ? JSON.stringify(changes) : null}, ${ipAddress || null}, ${now})
    `;
  }

  async getForResource(tenantSlug: TenantSlug, resource: string, resourceId: ResourceId): Promise<AuditLog[]> {
    return this.sql`
      select * from admin_audit_logs
      where tenant_slug = ${tenantSlug} and resource = ${resource} and resource_id = ${resourceId}
      order by created_at desc
      limit 100
    `;
  }

  async getForUser(tenantSlug: TenantSlug, userId: UserId): Promise<AuditLog[]> {
    return this.sql`
      select * from admin_audit_logs
      where tenant_slug = ${tenantSlug} and user_id = ${userId}
      order by created_at desc
      limit 100
    `;
  }
}
