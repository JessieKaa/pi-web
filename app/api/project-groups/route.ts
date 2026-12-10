import { assignGroup, GROUP_ID_PATTERN, isAbsoluteProjectPath, MAX_GROUP_NAME_LENGTH, MAX_PROJECT_GROUPS, normalizeProjectGroups, removeGroup, type ProjectGroups } from "@/lib/project-groups";
import { readUiState, updateUiState } from "@/lib/ui-state";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

const forbidden = () => Response.json({ error: "Untrusted API request" }, { status: 403 });
const bad = (error: string) => Response.json({ error }, { status: 400 });
const failed = (error: unknown) => Response.json({ error: String(error) }, { status: 500 });
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
async function bodyFor(req: Request): Promise<unknown> { try { return await req.json(); } catch { return null; } }
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return forbidden();
  try { return Response.json(readUiState().projectGroups); } catch (error) { return failed(error); }
}
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return forbidden();
  if (!hasJsonContentType(req)) return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  const body = await bodyFor(req);
  if (!isRecord(body) || !Array.isArray(body.groups) || body.groups.length > MAX_PROJECT_GROUPS) return bad("groups must be an array of at most 30 groups");
  const ids = new Set<string>();
  for (const group of body.groups) {
    if (!isRecord(group) || typeof group.id !== "string" || !GROUP_ID_PATTERN.test(group.id) || ids.has(group.id) || typeof group.name !== "string" || !group.name.trim() || group.name.trim().length > MAX_GROUP_NAME_LENGTH || !Number.isInteger(group.order)) return bad("Invalid group");
    ids.add(group.id);
  }
  const expected = body.expectedGroupIds;
  if (expected !== undefined && (!Array.isArray(expected) || expected.some((id) => typeof id !== "string"))) {
    return bad("expectedGroupIds must be an array of group ids");
  }
  try {
    const groups = body.groups;
    const result = await updateUiState<'conflict' | ProjectGroups>((state) => {
      if (expected !== undefined) {
        const current = state.projectGroups.groups.map((group) => group.id).sort();
        const seen = [...new Set(expected as string[])].sort();
        // A full-array replace from a stale editor would silently drop groups
        // another browser created (and their memberships). Refuse it and let the
        // caller rebase on the state in this response.
        if (current.length !== seen.length || current.some((id, index) => id !== seen[index])) {
          return { state, result: "conflict" };
        }
      }
      const projectGroups = normalizeProjectGroups({ groups, members: state.projectGroups.members });
      return { state: { ...state, projectGroups }, result: projectGroups };
    });
    if (result === "conflict") {
      return Response.json({ error: "Groups changed in another session", ...readUiState().projectGroups }, { status: 409 });
    }
    return Response.json(result);
  } catch (error) { return failed(error); }
}
export async function PATCH(req: Request) {
  if (!isApiRequestAllowed(req)) return forbidden();
  if (!hasJsonContentType(req)) return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  const body = await bodyFor(req);
  if (!isRecord(body) || typeof body.path !== "string" || !isAbsoluteProjectPath(body.path) || !(body.groupId === null || typeof body.groupId === "string" && GROUP_ID_PATTERN.test(body.groupId))) return bad("Invalid path or groupId");
  const path = body.path, groupId = body.groupId as string | null;
  try {
    const result = await updateUiState(state => {
      if (groupId !== null && !state.projectGroups.groups.some(group => group.id === groupId)) return { state, result: null };
      const projectGroups = { ...state.projectGroups, members: assignGroup(state.projectGroups.members, path, groupId) };
      return { state: { ...state, projectGroups }, result: projectGroups };
    });
    return result === null ? bad("Unknown groupId") : Response.json(result);
  } catch (error) { return failed(error); }
}
export async function DELETE(req: Request) {
  if (!isApiRequestAllowed(req)) return forbidden();
  const id = new URL(req.url).searchParams.get("id");
  if (!id || !GROUP_ID_PATTERN.test(id)) return bad("Invalid id");
  try {
    return Response.json(await updateUiState(state => {
      const projectGroups = removeGroup(state.projectGroups.groups, state.projectGroups.members, id);
      return { state: { ...state, projectGroups }, result: projectGroups };
    }));
  } catch (error) { return failed(error); }
}
