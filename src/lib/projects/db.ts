/**
 * Projects Database Service Layer
 * Handles all project-related database operations
 */

import { db, tryBlock } from "../sql-client";
import {
  Project,
  Workstream,
  Task,
  TaskAssignment,
  TimeLog,
  CapacitySnapshot,
  EmployeeSkill,
  AssignmentRecommendation,
  ProjectCreateInput,
  ProjectUpdateInput,
  WorkstreamCreateInput,
  TaskCreateInput,
  TaskAssignmentCreateInput,
  TimeLogCreateInput,
} from "./types";

// ============================================================
// PROJECT OPERATIONS
// ============================================================

export async function createProject(
  tenantSlug: string,
  input: ProjectCreateInput,
  createdBy: string
): Promise<Project | null> {
  try {
    const result = await db.query(
      `
      INSERT INTO projects (
        tenant_slug, code, name, description, status, priority,
        start_date, planned_end_date, budget_id, total_budget_amount,
        scope_description, deliverables, project_manager_id, sponsor_id,
        department_id, branch_id, approval_status, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
      RETURNING *
      `,
      [
        tenantSlug,
        input.code,
        input.name,
        input.description || null,
        input.status || "PLANNING",
        input.priority || "MEDIUM",
        input.startDate || null,
        input.plannedEndDate || null,
        input.budgetId || null,
        input.totalBudgetAmount || null,
        input.scopeDescription || null,
        input.deliverables || null,
        input.projectManagerId || null,
        input.sponsorId || null,
        input.departmentId || null,
        input.branchId || null,
        "DRAFT",
        createdBy,
      ]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error creating project:", error);
    throw error;
  }
}

export async function getProject(id: string, tenantSlug: string): Promise<Project | null> {
  try {
    const result = await db.query(
      `SELECT * FROM projects WHERE id = $1 AND tenant_slug = $2`,
      [id, tenantSlug]
    );
    return result.rows[0] || null;
  } catch (error) {
    console.error("Error fetching project:", error);
    throw error;
  }
}

/**
 * Every writer that takes a caller-supplied project_id must verify the
 * project belongs to the tenant — otherwise inserts create rows under the
 * caller's tenant_slug pointing at another tenant's project (orphans), and
 * the task-assignment path could mutate foreign tasks.
 */
export async function projectBelongsToTenant(projectId: string, tenantSlug: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM projects WHERE id = $1 AND tenant_slug = $2`,
    [projectId, tenantSlug]
  );
  return result.rows.length > 0;
}

export async function getProjectsByStatus(
  tenantSlug: string,
  status: string,
  limit = 50,
  offset = 0
): Promise<Project[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM projects 
      WHERE tenant_slug = $1 AND status = $2
      ORDER BY created_at DESC
      LIMIT $3 OFFSET $4
      `,
      [tenantSlug, status, limit, offset]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching projects by status:", error);
    throw error;
  }
}

export async function getAllProjectsForTenant(
  tenantSlug: string,
  limit = 100,
  offset = 0
): Promise<Project[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM projects 
      WHERE tenant_slug = $1
      ORDER BY created_at DESC
      LIMIT $2 OFFSET $3
      `,
      [tenantSlug, limit, offset]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching all projects:", error);
    throw error;
  }
}

export async function updateProject(
  id: string,
  tenantSlug: string,
  input: ProjectUpdateInput
): Promise<Project | null> {
  try {
    const updates: string[] = [];
    const values: any[] = [];
    let paramCount = 1;

    if (input.name) {
      updates.push(`name = $${paramCount}`);
      values.push(input.name);
      paramCount++;
    }
    if (input.description !== undefined) {
      updates.push(`description = $${paramCount}`);
      values.push(input.description);
      paramCount++;
    }
    if (input.status) {
      updates.push(`status = $${paramCount}`);
      values.push(input.status);
      paramCount++;
    }
    if (input.priority) {
      updates.push(`priority = $${paramCount}`);
      values.push(input.priority);
      paramCount++;
    }
    if (input.startDate) {
      updates.push(`start_date = $${paramCount}`);
      values.push(input.startDate);
      paramCount++;
    }
    if (input.plannedEndDate) {
      updates.push(`planned_end_date = $${paramCount}`);
      values.push(input.plannedEndDate);
      paramCount++;
    }
    if (input.totalBudgetAmount !== undefined) {
      updates.push(`total_budget_amount = $${paramCount}`);
      values.push(input.totalBudgetAmount);
      paramCount++;
    }
    if (input.projectManagerId !== undefined) {
      updates.push(`project_manager_id = $${paramCount}`);
      values.push(input.projectManagerId);
      paramCount++;
    }
    if (input.approvalStatus) {
      updates.push(`approval_status = $${paramCount}`);
      values.push(input.approvalStatus);
      paramCount++;
    }

    updates.push("updated_at = CURRENT_TIMESTAMP");
    values.push(id, tenantSlug);

    if (updates.length === 1) return getProject(id, tenantSlug);

    const result = await db.query(
      `
      UPDATE projects 
      SET ${updates.join(", ")}
      WHERE id = $${paramCount} AND tenant_slug = $${paramCount + 1}
      RETURNING *
      `,
      values
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error updating project:", error);
    throw error;
  }
}

export async function deleteProject(
  id: string,
  tenantSlug: string
): Promise<boolean> {
  try {
    const result = await db.query(
      `DELETE FROM projects WHERE id = $1 AND tenant_slug = $2 RETURNING id`,
      [id, tenantSlug]
    );
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error("Error deleting project:", error);
    throw error;
  }
}

// ============================================================
// API RESPONSE MAPPING
// ============================================================

/** DB rows are snake_case; Project fields are camelCase. Accept either so a
 * raw `select *` row and a normalized Project both map correctly. */
function flex<T = any>(row: any, camel: string, snake?: string): T | undefined {
  return row?.[camel] ?? row?.[snake ?? camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];
}

export function toProjectResponse(project: Project) {
  const statusLabels: Record<string, string> = {
    PLANNING: "Planning",
    INITIATED: "Initiated",
    IN_PROGRESS: "In Progress",
    ON_HOLD: "On Hold",
    COMPLETED: "Completed",
    ARCHIVED: "Archived",
    CANCELLED: "Cancelled",
  };
  const priorityLabels: Record<string, string> = {
    LOW: "Low",
    MEDIUM: "Medium",
    HIGH: "High",
    CRITICAL: "Critical",
  };
  const progressFromStatus = (status: string) => {
    switch (status) {
      case "COMPLETED":
      case "ARCHIVED":
        return 100;
      case "IN_PROGRESS":
        return 50;
      case "ON_HOLD":
        return 25;
      case "INITIATED":
        return 10;
      default:
        return 0;
    }
  };
  const toDateString = (value: any) => {
    if (!value) return undefined;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  };
  const formatCurrency = (amount: number | null | undefined) => {
    const n = Number(amount) || 0;
    return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  };

  return {
    id: project.id,
    name: project.name,
    description: project.description ?? "",
    objective: project.description ?? project.scopeDescription ?? "",
    status: statusLabels[(project as any).status] ?? (project as any).status,
    priority: priorityLabels[(project as any).priority] ?? (project as any).priority,
    progress: progressFromStatus((project as any).status),
    startDate: toDateString(flex(project, "startDate") as any),
    start: toDateString(flex(project, "startDate") as any),
    dueDate: toDateString(flex(project, "plannedEndDate") as any),
    endDate: toDateString(flex(project, "plannedEndDate") as any),
    end: toDateString(flex(project, "plannedEndDate") as any),
    teamMembers: 0,
    budget: formatCurrency(Number(flex(project, "totalBudgetAmount") ?? 0)),
    budgetApproved: Number(flex(project, "totalBudgetAmount") ?? 0),
    budgetSpent: 0,
    subsidiary: "",
    departments: [],
    region: "",
    owner: flex(project, "projectManagerId") ?? flex(project, "createdBy") ?? "Unassigned",
    manager: flex(project, "projectManagerId") ?? flex(project, "createdBy") ?? "Unassigned",
    approvalStatus: flex(project, "approvalStatus") ?? "DRAFT",
    createdAt: toDateString(flex(project, "createdAt") as any),
    updatedAt: toDateString(flex(project, "updatedAt") as any),
  };
}

// ============================================================
// WORKSTREAM OPERATIONS
// ============================================================

export async function createWorkstream(
  tenantSlug: string,
  input: WorkstreamCreateInput,
  createdBy: string
): Promise<Workstream | null> {
  try {
    if (!(await projectBelongsToTenant(input.projectId, tenantSlug))) return null;
    const result = await db.query(
      `
      INSERT INTO workstreams (
        project_id, tenant_slug, code, name, description,
        planned_start_date, planned_end_date, allocated_budget,
        status, priority, workstream_lead_id, owner_department_id, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *
      `,
      [
        input.projectId,
        tenantSlug,
        input.code,
        input.name,
        input.description || null,
        input.plannedStartDate || null,
        input.plannedEndDate || null,
        input.allocatedBudget || null,
        input.status || "PLANNED",
        input.priority || 100,
        input.workstreamLeadId || null,
        input.ownerDepartmentId || null,
        createdBy,
      ]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error creating workstream:", error);
    throw error;
  }
}

export async function getWorkstreamsForProject(
  projectId: string,
  tenantSlug: string
): Promise<Workstream[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM workstreams 
      WHERE project_id = $1 AND tenant_slug = $2
      ORDER BY priority ASC, created_at ASC
      `,
      [projectId, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching workstreams:", error);
    throw error;
  }
}

export async function getAllWorkstreamsForTenant(
  tenantSlug: string
): Promise<Workstream[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM workstreams 
      WHERE tenant_slug = $1
      ORDER BY priority ASC, created_at ASC
      `,
      [tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching tenant workstreams:", error);
    throw error;
  }
}

// ============================================================
// TASK OPERATIONS
// ============================================================

export async function createTask(
  tenantSlug: string,
  input: TaskCreateInput,
  createdBy: string
): Promise<Task | null> {
  try {
    if (!(await projectBelongsToTenant(input.projectId, tenantSlug))) return null;
    const result = await db.query(
      `
      INSERT INTO tasks (
        workstream_id, project_id, tenant_slug, code, title, description,
        planned_start_date, planned_end_date, duration_days,
        estimated_hours, estimated_cost, status, priority, percent_complete,
        depends_on_task_id, required_skills, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      RETURNING *
      `,
      [
        input.workstreamId,
        input.projectId,
        tenantSlug,
        input.code,
        input.title,
        input.description || null,
        input.plannedStartDate || null,
        input.plannedEndDate || null,
        input.durationDays || null,
        input.estimatedHours || null,
        input.estimatedCost || null,
        input.status || "NOT_STARTED",
        input.priority || 100,
        input.percentComplete || 0,
        input.dependsOnTaskId || null,
        input.requiredSkills || [],
        createdBy,
      ]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error creating task:", error);
    throw error;
  }
}

export async function getTasksForWorkstream(
  workstreamId: string,
  tenantSlug: string
): Promise<Task[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM tasks 
      WHERE workstream_id = $1 AND tenant_slug = $2
      ORDER BY priority ASC, created_at ASC
      `,
      [workstreamId, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching tasks:", error);
    throw error;
  }
}

export async function getUnassignedTasks(
  projectId: string,
  tenantSlug: string
): Promise<Task[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM tasks 
      WHERE project_id = $1 AND tenant_slug = $2 AND is_assigned = false
      ORDER BY priority DESC, created_at ASC
      `,
      [projectId, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching unassigned tasks:", error);
    throw error;
  }
}

export async function getTasksForProject(
  projectId: string,
  tenantSlug: string
): Promise<Task[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM tasks 
      WHERE project_id = $1 AND tenant_slug = $2
      ORDER BY priority ASC, created_at ASC
      `,
      [projectId, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching project tasks:", error);
    throw error;
  }
}

export async function getAllTasksForTenant(
  tenantSlug: string
): Promise<Task[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM tasks 
      WHERE tenant_slug = $1
      ORDER BY priority ASC, created_at ASC
      `,
      [tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching tenant tasks:", error);
    throw error;
  }
}

export async function getTaskById(
  id: string,
  tenantSlug: string
): Promise<Task | null> {
  try {
    const result = await db.query(
      `SELECT * FROM tasks WHERE id = $1 AND tenant_slug = $2`,
      [id, tenantSlug]
    );
    return result.rows[0] || null;
  } catch (error) {
    console.error("Error fetching task:", error);
    throw error;
  }
}

export async function updateTask(
  id: string,
  tenantSlug: string,
  input: Partial<TaskCreateInput>
): Promise<Task | null> {
  try {
    const updates: string[] = [];
    const values: any[] = [];
    let paramCount = 1;

    if (input.title !== undefined) {
      updates.push(`title = $${paramCount}`);
      values.push(input.title);
      paramCount++;
    }
    if (input.description !== undefined) {
      updates.push(`description = $${paramCount}`);
      values.push(input.description);
      paramCount++;
    }
    if (input.status !== undefined) {
      updates.push(`status = $${paramCount}`);
      values.push(input.status);
      paramCount++;
    }
    if (input.priority !== undefined) {
      updates.push(`priority = $${paramCount}`);
      values.push(input.priority);
      paramCount++;
    }
    if (input.percentComplete !== undefined) {
      updates.push(`percent_complete = $${paramCount}`);
      values.push(input.percentComplete);
      paramCount++;
    }
    if (input.dependsOnTaskId !== undefined) {
      updates.push(`depends_on_task_id = $${paramCount}`);
      values.push(input.dependsOnTaskId || null);
      paramCount++;
    }

    // Dependency gate: a task can't start while its predecessor is unfinished.
    if (input.status === "IN_PROGRESS" || (input.percentComplete ?? 0) > 0) {
      const self = input.dependsOnTaskId !== undefined
        ? input.dependsOnTaskId
        : ((await getTaskById(id, tenantSlug)) as any)?.depends_on_task_id;
      if (self) {
        const dep = (await getTaskById(self, tenantSlug)) as any;
        if (dep && dep.status !== "COMPLETED") {
          throw new Error(`Task is blocked by dependency "${dep.title ?? dep.code ?? self}" — complete it first`);
        }
      }
    }

    if (input.plannedEndDate !== undefined) {
      updates.push(`planned_end_date = $${paramCount}`);
      values.push(input.plannedEndDate);
      paramCount++;
    }

    updates.push("updated_at = CURRENT_TIMESTAMP");
    values.push(id, tenantSlug);

    if (updates.length === 1) return getTaskById(id, tenantSlug);

    const result = await db.query(
      `
      UPDATE tasks 
      SET ${updates.join(", ")}
      WHERE id = $${paramCount} AND tenant_slug = $${paramCount + 1}
      RETURNING *
      `,
      values
    );
    return result.rows[0] || null;
  } catch (error) {
    console.error("Error updating task:", error);
    throw error;
  }
}

export async function deleteTask(id: string, tenantSlug: string): Promise<boolean> {
  try {
    const result = await db.query(
      `DELETE FROM tasks WHERE id = $1 AND tenant_slug = $2 RETURNING id`,
      [id, tenantSlug]
    );
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error("Error deleting task:", error);
    throw error;
  }
}

export async function getOrCreateDefaultWorkstream(
  projectId: string,
  tenantSlug: string,
  createdBy: string
): Promise<Workstream | null> {
  try {
    if (!(await projectBelongsToTenant(projectId, tenantSlug))) return null;
    const existing = await db.query(
      `SELECT * FROM workstreams WHERE project_id = $1 AND tenant_slug = $2 ORDER BY created_at ASC LIMIT 1`,
      [projectId, tenantSlug]
    );
    if (existing.rows[0]) return existing.rows[0];

    const result = await db.query(
      `
      INSERT INTO workstreams (
        project_id, tenant_slug, code, name, description, status, priority, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
      `,
      [projectId, tenantSlug, "WS-DEFAULT", "Default Workstream", "Auto-created workstream", "ACTIVE", 1, createdBy]
    );
    return result.rows[0] || null;
  } catch (error) {
    console.error("Error ensuring default workstream:", error);
    throw error;
  }
}

// ============================================================
// TASK ASSIGNMENT OPERATIONS
// ============================================================

export async function createTaskAssignment(
  tenantSlug: string,
  input: TaskAssignmentCreateInput,
  createdBy: string
): Promise<TaskAssignment | null> {
  try {
    if (!(await projectBelongsToTenant(input.projectId, tenantSlug))) return null;
    const result = await db.query(
      `
      INSERT INTO task_assignments (
        task_id, project_id, tenant_slug, employee_id,
        assigned_hours, assigned_percentage, assignment_start_date,
        assignment_end_date, status, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
      `,
      [
        input.taskId,
        input.projectId,
        tenantSlug,
        input.employeeId,
        input.assignedHours || null,
        input.assignedPercentage || null,
        input.assignmentStartDate,
        input.assignmentEndDate || null,
        input.status || "PROPOSED",
        createdBy,
      ]
    );

    // Mark task as assigned (tenant-scoped — task_id may reference a
    // foreign tenant's row if the caller passed one).
    await db.query(
      `UPDATE tasks SET is_assigned = true WHERE id = $1 AND tenant_slug = $2`,
      [input.taskId, tenantSlug]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error creating task assignment:", error);
    throw error;
  }
}

export async function getAssignmentsForTask(
  taskId: string,
  tenantSlug: string
): Promise<any[]> {
  try {
    const result = await db.query(
      `
      SELECT
        ta.*,
        e.name AS employee_name,
        e.email AS employee_email,
        e.department_id AS employee_department_id,
        d.name AS employee_department_name
      FROM task_assignments ta
      LEFT JOIN admin_employees e ON e.id = ta.employee_id
      LEFT JOIN admin_departments d ON d.id = e.department_id
      WHERE ta.task_id = $1 AND ta.tenant_slug = $2
        AND ta.status NOT IN ('REJECTED', 'REASSIGNED')
      ORDER BY ta.created_at ASC
      `,
      [taskId, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching task assignments:", error);
    throw error;
  }
}

export async function getAssignmentsForTasks(
  taskIds: string[],
  tenantSlug: string
): Promise<any[]> {
  if (taskIds.length === 0) return [];
  try {
    const result = await db.query(
      `
      SELECT
        ta.*,
        e.name AS employee_name,
        e.email AS employee_email,
        e.department_id AS employee_department_id,
        d.name AS employee_department_name
      FROM task_assignments ta
      LEFT JOIN admin_employees e ON e.id = ta.employee_id
      LEFT JOIN admin_departments d ON d.id = e.department_id
      WHERE ta.task_id = ANY($1::uuid[]) AND ta.tenant_slug = $2
        AND ta.status NOT IN ('REJECTED', 'REASSIGNED')
      ORDER BY ta.created_at ASC
      `,
      [taskIds, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching task assignments for tasks:", error);
    throw error;
  }
}

export async function getHODsForEmployees(
  employeeIds: string[],
  tenantSlug: string
): Promise<Map<string, { hodId: string; hodName: string; departmentName: string }>> {
  const result = new Map<string, { hodId: string; hodName: string; departmentName: string }>();
  if (employeeIds.length === 0) return result;
  try {
await tryBlock(async () => {
    const res = await db.query(
      `
      SELECT e.id AS employee_id, d.manager_id AS hod_id, m.name AS hod_name, d.name AS department_name
      FROM admin_employees e
      JOIN admin_departments d ON d.id = e.department_id AND d.tenant_slug = e.tenant_slug
      LEFT JOIN admin_employees m ON m.id = d.manager_id
      WHERE e.id = ANY($1::text[]) AND e.tenant_slug = $2 AND d.manager_id IS NOT NULL
      `,
      [employeeIds, tenantSlug]
    );
    for (const row of res.rows) {
      result.set(row.employee_id, {
        hodId: row.hod_id,
        hodName: row.hod_name ?? "HOD",
        departmentName: row.department_name ?? "",
      });
    }
  
});
} catch (error) {
    console.error("Error fetching HODs for employees:", error);
  }
  return result;
}

export async function removeTaskAssignment(
  id: string,
  tenantSlug: string
): Promise<boolean> {
  try {
    const existing = await db.query(
      `SELECT task_id FROM task_assignments WHERE id = $1 AND tenant_slug = $2`,
      [id, tenantSlug]
    );
    if (!existing.rows[0]) return false;
    const taskId = existing.rows[0].task_id;

    const result = await db.query(
      `DELETE FROM task_assignments WHERE id = $1 AND tenant_slug = $2 RETURNING id`,
      [id, tenantSlug]
    );

    const remaining = await db.query(
      `SELECT COUNT(*)::int AS cnt FROM task_assignments WHERE task_id = $1 AND status NOT IN ('REJECTED', 'REASSIGNED')`,
      [taskId]
    );
    if ((remaining.rows[0]?.cnt ?? 0) === 0) {
      await db.query(`UPDATE tasks SET is_assigned = false WHERE id = $1`, [taskId]);
    }

    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error("Error removing task assignment:", error);
    throw error;
  }
}

export async function getAssignmentsForEmployee(
  employeeId: string,
  tenantSlug: string
): Promise<TaskAssignment[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM task_assignments 
      WHERE employee_id = $1 AND tenant_slug = $2 AND status = 'ACCEPTED'
      ORDER BY assignment_start_date ASC
      `,
      [employeeId, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching assignments:", error);
    throw error;
  }
}

export async function approveTaskAssignment(
  id: string,
  tenantSlug: string,
  approvedBy: string
): Promise<TaskAssignment | null> {
  try {
    const result = await db.query(
      `
      UPDATE task_assignments 
      SET status = 'ACCEPTED', approved_by = $1, approved_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND tenant_slug = $3
      RETURNING *
      `,
      [approvedBy, id, tenantSlug]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error approving assignment:", error);
    throw error;
  }
}

// ============================================================
// TIME LOG OPERATIONS
// ============================================================

export async function logTime(
  tenantSlug: string,
  input: TimeLogCreateInput,
  createdBy: string
): Promise<TimeLog | null> {
  try {
    const result = await db.query(
      `
      INSERT INTO time_logs (
        task_assignment_id, task_id, project_id, employee_id, tenant_slug,
        log_date, hours_logged, description, activity_type, billable,
        approval_status, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *
      `,
      [
        input.taskAssignmentId,
        input.taskId,
        input.projectId,
        input.employeeId || createdBy,
        tenantSlug,
        input.logDate,
        input.hoursLogged,
        input.description || null,
        input.activityType || null,
        input.billable || false,
        "SUBMITTED",
        createdBy,
      ]
    );

    // Update assignment's actual hours
    await db.query(
      `
      UPDATE task_assignments 
      SET actual_hours_logged = actual_hours_logged + $1
      WHERE id = $2
      `,
      [input.hoursLogged, input.taskAssignmentId]
    );

    // Roll hours + cost up to the task — tasks.actual_cost feeds the
    // projects.over-budget automation trigger (SUM(actual_cost) vs
    // projects.total_budget_amount). Hourly cost ≈ monthly salary ÷ 173.33
    // (21.67 working days × 8h). Employees without a salary still accrue hours.
    const loggedEmployeeId = input.employeeId || createdBy;
    const empRows = await db.query(
      `select coalesce(salary, 0)::float as salary from admin_employees where id = $1 and tenant_slug = $2`,
      [loggedEmployeeId, tenantSlug]
    );
    const hourlyRate = empRows.rows[0]?.salary > 0 ? empRows.rows[0].salary / 173.33 : 0;
    await db.query(
      `update tasks
       set actual_hours_spent = coalesce(actual_hours_spent, 0) + $1,
           actual_cost = coalesce(actual_cost, 0) + $2,
           updated_at = now()
       where id = $3 and tenant_slug = $4`,
      [input.hoursLogged, Math.round(input.hoursLogged * hourlyRate * 100) / 100, input.taskId, tenantSlug]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error logging time:", error);
    throw error;
  }
}

export async function getTimeLogsForEmployee(
  employeeId: string,
  tenantSlug: string,
  fromDate: Date,
  toDate: Date
): Promise<TimeLog[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM time_logs 
      WHERE employee_id = $1 AND tenant_slug = $2 
        AND log_date >= $3 AND log_date <= $4
      ORDER BY log_date DESC
      `,
      [employeeId, tenantSlug, fromDate, toDate]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching time logs:", error);
    throw error;
  }
}

export async function getTimeLogsForProject(
  projectId: string,
  tenantSlug: string
): Promise<TimeLog[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM time_logs 
      WHERE project_id = $1 AND tenant_slug = $2
      ORDER BY log_date DESC
      `,
      [projectId, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching project time logs:", error);
    throw error;
  }
}

export async function approveTimeLog(
  id: string,
  tenantSlug: string,
  approvedBy: string
): Promise<TimeLog | null> {
  try {
    const result = await db.query(
      `
      UPDATE time_logs 
      SET approval_status = 'APPROVED', approved_by = $1, approved_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND tenant_slug = $3
      RETURNING *
      `,
      [approvedBy, id, tenantSlug]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error approving time log:", error);
    throw error;
  }
}

// ============================================================
// CAPACITY SNAPSHOT OPERATIONS
// ============================================================

export async function getLatestCapacitySnapshot(
  employeeId: string,
  tenantSlug: string
): Promise<CapacitySnapshot | null> {
  try {
    const result = await db.query(
      `
      SELECT * FROM capacity_snapshots 
      WHERE employee_id = $1 AND tenant_slug = $2
      ORDER BY snapshot_date DESC
      LIMIT 1
      `,
      [employeeId, tenantSlug]
    );
    return result.rows[0] || null;
  } catch (error) {
    console.error("Error fetching capacity snapshot:", error);
    throw error;
  }
}

export async function createCapacitySnapshot(
  tenantSlug: string,
  employeeId: string,
  data: Partial<CapacitySnapshot>
): Promise<CapacitySnapshot | null> {
  try {
    const result = await db.query(
      `
      INSERT INTO capacity_snapshots (
        tenant_slug, employee_id, snapshot_date,
        total_available_hours, allocated_to_projects_hours,
        allocated_to_maintenance_hours, available_capacity_hours,
        utilization_percentage, forecasted_allocation_next_30days,
        forecasted_allocation_next_90days, over_allocated_risk,
        skill_gap_risk
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *
      `,
      [
        tenantSlug,
        employeeId,
        data.snapshotDate || new Date(),
        data.totalAvailableHours || 160,
        data.allocatedToProjectsHours || 0,
        data.allocatedToMaintenanceHours || 0,
        data.availableCapacityHours || 160,
        data.utilizationPercentage || 0,
        data.forecastedAllocationNext30Days || 0,
        data.forecastedAllocationNext90Days || 0,
        data.overAllocatedRisk || false,
        data.skillGapRisk || false,
      ]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error creating capacity snapshot:", error);
    throw error;
  }
}

// ============================================================
// SKILL OPERATIONS
// ============================================================

export async function getEmployeeSkills(
  employeeId: string,
  tenantSlug: string
): Promise<EmployeeSkill[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM employee_skills 
      WHERE employee_id = $1 AND tenant_slug = $2
      ORDER BY proficiency_level DESC, years_of_experience DESC
      `,
      [employeeId, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching employee skills:", error);
    throw error;
  }
}

// ============================================================
// ASSIGNMENT RECOMMENDATION OPERATIONS
// ============================================================

export async function createAssignmentRecommendation(
  tenantSlug: string,
  taskId: string,
  projectId: string,
  recommendedEmployeeId: string,
  data: {
    fitScore?: number;
    reason?: string;
    skillsMatchScore?: number;
    capacityScore?: number;
    availabilityScore?: number;
    performanceHistoryScore?: number;
  },
  createdBy: string
): Promise<AssignmentRecommendation | null> {
  try {
    const result = await db.query(
      `
      INSERT INTO assignment_recommendations (
        task_id, project_id, tenant_slug, recommended_employee_id,
        fit_score, recommendation_reason,
        skills_match_score, capacity_score, availability_score,
        performance_history_score, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
      `,
      [
        taskId,
        projectId,
        tenantSlug,
        recommendedEmployeeId,
        data.fitScore || null,
        data.reason || null,
        data.skillsMatchScore || null,
        data.capacityScore || null,
        data.availabilityScore || null,
        data.performanceHistoryScore || null,
        createdBy,
      ]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Error creating assignment recommendation:", error);
    throw error;
  }
}

export async function getAssignmentRecommendations(
  taskId: string,
  tenantSlug: string
): Promise<AssignmentRecommendation[]> {
  try {
    const result = await db.query(
      `
      SELECT * FROM assignment_recommendations 
      WHERE task_id = $1 AND tenant_slug = $2 AND status IN ('NEW', 'VIEWED')
      ORDER BY fit_score DESC
      `,
      [taskId, tenantSlug]
    );
    return result.rows;
  } catch (error) {
    console.error("Error fetching recommendations:", error);
    throw error;
  }
}

// ============================================================
// PROJECT TEAM OPERATIONS
// ============================================================

async function ensureProjectTeamTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS project_team (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id TEXT NOT NULL,
      tenant_slug TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

export async function getProjectTeam(
  projectId: string,
  tenantSlug: string
): Promise<any[]> {
  await ensureProjectTeamTable();
  const result = await db.query(
    `SELECT * FROM project_team WHERE project_id = $1 AND tenant_slug = $2 ORDER BY created_at DESC`,
    [projectId, tenantSlug]
  );
  return result.rows;
}

export async function addProjectTeamMember(
  projectId: string,
  tenantSlug: string,
  data: { email: string; role: string },
  createdBy: string
): Promise<any | null> {
  await ensureProjectTeamTable();
  if (!(await projectBelongsToTenant(projectId, tenantSlug))) return null;
  const result = await db.query(
    `
    INSERT INTO project_team (project_id, tenant_slug, email, role, created_by)
    VALUES ($1, $2, $3, $4, $5)
    RETURNING *
    `,
    [projectId, tenantSlug, data.email, data.role, createdBy]
  );
  return result.rows[0] || null;
}

export async function updateProjectTeamMember(
  id: string,
  tenantSlug: string,
  data: { role?: string; email?: string }
): Promise<any | null> {
  await ensureProjectTeamTable();
  const updates: string[] = [];
  const values: any[] = [];
  let paramCount = 1;

  if (data.role !== undefined) {
    updates.push(`role = $${paramCount}`);
    values.push(data.role);
    paramCount++;
  }
  if (data.email !== undefined) {
    updates.push(`email = $${paramCount}`);
    values.push(data.email);
    paramCount++;
  }
  if (updates.length === 0) {
    const existing = await db.query(`SELECT * FROM project_team WHERE id = $1 AND tenant_slug = $2`, [id, tenantSlug]);
    return existing.rows[0] || null;
  }
  updates.push("updated_at = CURRENT_TIMESTAMP");
  values.push(id, tenantSlug);

  const result = await db.query(
    `
    UPDATE project_team
    SET ${updates.join(", ")}
    WHERE id = $${paramCount} AND tenant_slug = $${paramCount + 1}
    RETURNING *
    `,
    values
  );
  return result.rows[0] || null;
}

export async function removeProjectTeamMember(
  id: string,
  tenantSlug: string
): Promise<boolean> {
  await ensureProjectTeamTable();
  const result = await db.query(
    `DELETE FROM project_team WHERE id = $1 AND tenant_slug = $2 RETURNING id`,
    [id, tenantSlug]
  );
  return (result.rowCount ?? 0) > 0;
}

// ============================================================
// PROJECT BUDGET OPERATIONS
// ============================================================

async function ensureBudgetAllocationsTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS project_budget_allocations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id TEXT NOT NULL,
      tenant_slug TEXT NOT NULL,
      category TEXT NOT NULL,
      allocated NUMERIC(15,2) NOT NULL DEFAULT 0,
      spent NUMERIC(15,2) NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

export async function getBudgetAllocationsForProject(
  projectId: string,
  tenantSlug: string
): Promise<any[]> {
  await ensureBudgetAllocationsTable();
  const result = await db.query(
    `SELECT * FROM project_budget_allocations WHERE project_id = $1 AND tenant_slug = $2 ORDER BY created_at DESC`,
    [projectId, tenantSlug]
  );
  return result.rows;
}

export async function createBudgetAllocation(
  projectId: string,
  tenantSlug: string,
  data: { category: string; allocated: number; spent?: number },
  createdBy: string
): Promise<any | null> {
  await ensureBudgetAllocationsTable();
  if (!(await projectBelongsToTenant(projectId, tenantSlug))) return null;
  const result = await db.query(
    `
    INSERT INTO project_budget_allocations (project_id, tenant_slug, category, allocated, spent, created_by)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING *
    `,
    [projectId, tenantSlug, data.category, data.allocated, data.spent ?? 0, createdBy]
  );
  return result.rows[0] || null;
}

export async function deleteBudgetAllocation(
  id: string,
  tenantSlug: string
): Promise<boolean> {
  await ensureBudgetAllocationsTable();
  const result = await db.query(
    `DELETE FROM project_budget_allocations WHERE id = $1 AND tenant_slug = $2 RETURNING id`,
    [id, tenantSlug]
  );
  return (result.rowCount ?? 0) > 0;
}

// ============================================================
// PROJECT CAPACITY OPERATIONS
// ============================================================

async function ensureCapacitySnapshotsTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS project_capacity_snapshots (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_slug TEXT NOT NULL,
      department TEXT NOT NULL,
      week_of DATE NOT NULL,
      available_hours NUMERIC(10,2) NOT NULL DEFAULT 0,
      assigned_hours NUMERIC(10,2) NOT NULL DEFAULT 0,
      utilization NUMERIC(5,2) NOT NULL DEFAULT 0,
      under_utilized BOOLEAN NOT NULL DEFAULT false,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

export async function getProjectCapacitySnapshots(
  tenantSlug: string
): Promise<any[]> {
  await ensureCapacitySnapshotsTable();
  const result = await db.query(
    `SELECT * FROM project_capacity_snapshots WHERE tenant_slug = $1 ORDER BY created_at DESC`,
    [tenantSlug]
  );
  return result.rows;
}

export async function upsertProjectCapacitySnapshot(
  tenantSlug: string,
  data: {
    department: string;
    weekOf: string;
    availableHours: number;
    assignedHours: number;
    utilization: number;
    underUtilized: boolean;
  },
  createdBy: string
): Promise<any | null> {
  await ensureCapacitySnapshotsTable();
  const result = await db.query(
    `
    INSERT INTO project_capacity_snapshots (tenant_slug, department, week_of, available_hours, assigned_hours, utilization, under_utilized, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (tenant_slug, department, week_of) DO UPDATE SET
      available_hours = EXCLUDED.available_hours,
      assigned_hours = EXCLUDED.assigned_hours,
      utilization = EXCLUDED.utilization,
      under_utilized = EXCLUDED.under_utilized,
      updated_at = CURRENT_TIMESTAMP
    RETURNING *
    `,
    [tenantSlug, data.department, data.weekOf, data.availableHours, data.assignedHours, data.utilization, data.underUtilized, createdBy]
  );
  return result.rows[0] || null;
}

// ============================================================
// PROJECT REPORT OPERATIONS
// ============================================================

async function ensureProjectReportsTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS project_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_slug TEXT NOT NULL,
      project_id TEXT,
      report_type TEXT NOT NULL DEFAULT 'daily',
      title TEXT,
      content TEXT NOT NULL,
      progress NUMERIC(5,2),
      blockers JSONB NOT NULL DEFAULT '[]',
      next_steps TEXT,
      recipients JSONB NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'submitted',
      submitted_by TEXT NOT NULL,
      submitted_by_name TEXT,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

export async function getProjectReports(
  tenantSlug: string,
  limit = 100
): Promise<any[]> {
  await ensureProjectReportsTable();
  const result = await db.query(
    `
    SELECT r.*, p.name AS project_name
    FROM project_reports r
    LEFT JOIN projects p ON p.id = r.project_id
    WHERE r.tenant_slug = $1
    ORDER BY r.created_at DESC
    LIMIT $2
    `,
    [tenantSlug, limit]
  );
  return result.rows;
}

export async function createProjectReport(
  tenantSlug: string,
  data: {
    projectId?: string | null;
    reportType: string;
    title?: string | null;
    content: string;
    progress?: number | null;
    blockers?: string[];
    nextSteps?: string | null;
    recipients?: string[];
    status?: string;
    submittedByName?: string | null;
  },
  createdBy: string
): Promise<any | null> {
  await ensureProjectReportsTable();
  const result = await db.query(
    `
    INSERT INTO project_reports (
      tenant_slug, project_id, report_type, title, content, progress,
      blockers, next_steps, recipients, status, submitted_by, submitted_by_name, created_by
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
    RETURNING *
    `,
    [
      tenantSlug,
      data.projectId ?? null,
      data.reportType,
      data.title ?? null,
      data.content,
      data.progress ?? null,
      JSON.stringify(data.blockers ?? []),
      data.nextSteps ?? null,
      JSON.stringify(data.recipients ?? []),
      data.status ?? "submitted",
      createdBy,
      data.submittedByName ?? null,
      createdBy,
    ]
  );
  return result.rows[0] || null;
}

// ============================================================
// PROJECT INVOICE OPERATIONS
// ============================================================

async function ensureProjectInvoicesTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS project_invoices (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_slug TEXT NOT NULL,
      project_id TEXT NOT NULL,
      invoice_number TEXT NOT NULL,
      amount NUMERIC(15,2) NOT NULL,
      due_date DATE,
      status TEXT NOT NULL DEFAULT 'draft',
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await db.query(`ALTER TABLE project_invoices ADD COLUMN IF NOT EXISTS finance_invoice_id TEXT`);
}

export async function getProjectInvoices(
  tenantSlug: string
): Promise<any[]> {
  await ensureProjectInvoicesTable();
  const result = await db.query(
    `SELECT * FROM project_invoices WHERE tenant_slug = $1 ORDER BY created_at DESC`,
    [tenantSlug]
  );
  return result.rows;
}

export async function createProjectInvoice(
  tenantSlug: string,
  data: {
    projectId: string;
    amount: number;
    dueDate: string;
  },
  createdBy: string
): Promise<any | null> {
  await ensureProjectInvoicesTable();
  if (!(await projectBelongsToTenant(data.projectId, tenantSlug))) return null;

  // A project invoice must exist in AR too — the project-scoped row links to
  // a real finance_invoices draft rather than living in a shadow table.
  const projRow = (await db.query(
    `select name, customer_name, customer_id from projects where id = $1 and tenant_slug = $2`,
    [data.projectId, tenantSlug]
  )).rows[0];
  if (!projRow) return null;

  const today = new Date().toISOString().split("T")[0];
  const { insertFinanceInvoice } = await import("../finance/db");
  const fin = await insertFinanceInvoice({
    tenantSlug,
    customerName: projRow.customer_name ?? `Project — ${projRow.name}`,
    customerCode: projRow.customer_id ?? undefined,
    invoiceNumber: `INV-PRJ-${Date.now().toString(36).toUpperCase()}`,
    issuedDate: today,
    dueDate: data.dueDate,
    status: "draft",
    notes: `Project invoice — ${projRow.name}`,
    lineItems: [{
      description: `Project services — ${projRow.name}`,
      quantity: 1,
      unitPrice: data.amount,
      amount: data.amount,
      accountCode: "4100",
    }],
    amount: data.amount,
    balanceDue: data.amount,
  } as any);

  const invoiceNumber = `INV-${Date.now()}`;
  const result = await db.query(
    `
    INSERT INTO project_invoices (tenant_slug, project_id, invoice_number, amount, due_date, status, created_by, finance_invoice_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    RETURNING *
    `,
    [tenantSlug, data.projectId, invoiceNumber, data.amount, data.dueDate, "draft", createdBy, fin.id]
  );
  return result.rows[0] || null;
}
