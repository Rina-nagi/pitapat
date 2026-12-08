function findProject(registry, projectId) {
  if (!projectId) return { project: null };
  const project = registry.find(projectId);
  const available = registry.records(false).map(row => row.id);
  if (!project) {
    return {
      status: 404,
      body: {
        error: `unknown project_id "${projectId}"; available projects: ${available.join(', ') || '(none)'}`,
        available_projects: available,
      },
    };
  }
  if (project.archived_at) {
    return {
      status: 409,
      body: {
        error: `project "${projectId}" is archived`,
        code: 'project_archived',
      },
    };
  }
  return { project };
}

function known(registry, id) {
  return findProject(registry, id).project || null;
}

module.exports = { findProject, known };
