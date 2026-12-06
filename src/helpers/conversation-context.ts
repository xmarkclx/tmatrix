import { z } from "zod";

const recordSchema = z.record(z.string(), z.unknown());
export const ancestorOrderKey = "ancestor_tasks.order";
const removablePrefixes = ["ancestor_tasks.", "personal_context_journal.", "project_context_journal.", "task.context_journal."];

/** Durable task inputs and explicitly marked context. */
export function conversationContext(history: unknown): Record<string, unknown> {
  const source = recordSchema.safeParse(history).data;
  if (!source) return {};
  const context: Record<string, unknown> = {};
  for (const key of ["global_context", "project_path"]) {
    if (Object.hasOwn(source, key)) context[key] = source[key] ?? null;
  }
  const projectBase = (value: unknown): unknown => {
    const project = recordSchema.safeParse(value).data;
    if (!project) return value;
    const { contextJournalEntries, ...base } = project;
    const projectId = normalizeId(project.id);
    if (projectId !== undefined) {
      for (const entry of entriesWithId(contextJournalEntries)) {
        const key = `project_context_journal.${projectId}.${entry.id}`;
        context[key] ??= { projectId, projectName: project.name, ...entry };
      }
    }
    return base;
  };
  for (const key of ["task_project", "context_project"]) {
    if (Object.hasOwn(source, key)) context[key] = projectBase(source[key] ?? null);
  }
  if (Object.hasOwn(source, "ancestor_projects")) {
    context.ancestor_projects = Array.isArray(source.ancestor_projects)
      ? source.ancestor_projects.map(projectBase) : source.ancestor_projects ?? null;
  }

  const task = recordSchema.safeParse(source.task).data;
  if (task) {
    for (const key of ["title", "description", "hiddenContext"]) {
      if (Object.hasOwn(task, key)) context[`task.${key}`] = task[key] ?? null;
    }
  }
  for (const entry of entriesWithId(source.personal_context_journal_entries)) {
    context[`personal_context_journal.${entry.id}`] = entry;
  }
  for (const entry of entriesWithId(source.task_context_journal_entries)) {
    context[`task.context_journal.${entry.id}`] = entry;
  }
  if (Array.isArray(source.ancestor_tasks)) {
    const ancestors = entriesWithId(source.ancestor_tasks);
    context[ancestorOrderKey] = ancestors.map(ancestor => ancestor.id);
    for (const ancestor of ancestors) {
      const { id: ancestorTaskId, title, description } = ancestor;
      const prefix = `ancestor_tasks.${ancestorTaskId}`;
      context[`${prefix}.title`] = { ancestorTaskId, title };
      context[`${prefix}.description`] = { ancestorTaskId, title, description };
      const owner = { ancestorTaskId, ancestorTitle: title };
      for (const comment of entriesWithId(ancestor.contextComments)) {
        context[`${prefix}.comment.${comment.id}`] = { ...owner, ...comment };
      }
      for (const entry of entriesWithId(ancestor.contextJournalEntries)) {
        context[`${prefix}.journal.${entry.id}`] = { ...owner, ...entry };
      }
    }
  }
  return context;
}

function normalizeId(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return undefined;
}

function entriesWithId(value: unknown): (Record<string, unknown> & { id: string })[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const record = recordSchema.safeParse(entry).data;
    const id = normalizeId(record?.id);
    return record && id !== undefined ? [{ ...record, id }] : [];
  });
}

export function isRemovableContextKey(key: string): boolean {
  return key !== ancestorOrderKey && removablePrefixes.some(prefix => key.startsWith(prefix));
}

export function contextHashValue(key: string, value: unknown): unknown {
  if (!key.startsWith("ancestor_tasks.") || !value || typeof value !== "object" ||
      !("ancestorTaskId" in value) || typeof value.ancestorTaskId !== "string") return value;
  const prefix = `ancestor_tasks.${value.ancestorTaskId}`;
  // The title key tracks renames. Other entries carry the title for display when their own content changes.
  if (key === `${prefix}.description` && "title" in value) {
    const { title, ...description } = value;
    return description;
  }
  if ((key.startsWith(`${prefix}.comment.`) || key.startsWith(`${prefix}.journal.`)) && "ancestorTitle" in value) {
    const { ancestorTitle, ...entry } = value;
    return entry;
  }
  return value;
}
