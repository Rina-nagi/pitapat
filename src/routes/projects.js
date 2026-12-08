const express = require('express');

function createProjectsRouter({ projects, projectCandidates, discoveryConsent, requireToken }) {
  const router = express.Router();
  router.use(requireToken);

  function fail(res, error) {
    return res.status(error.statusCode || 500).json({
      error: error.code || 'project_error',
      detail: error.message,
      ...(error.suggestion ? { suggestion: error.suggestion } : {}),
    });
  }

  function write(res, action, status = 200) {
    try {
      return res.status(status).json(action());
    } catch (error) {
      return fail(res, error);
    }
  }

  function discoveryFail(res, error) {
    return res.status(error.statusCode || 500).json({
      error: error.code || 'project_discovery_failed',
    });
  }

  router.get('/api/projects/candidates', async (req, res) => {
    try {
      return res.json(await projectCandidates.discover(discoveryConsent.read()));
    } catch (error) {
      return discoveryFail(res, error);
    }
  });

  router.get('/api/projects/folder-scan', async (req, res) => {
    try {
      return res.json(await projectCandidates.scan(req.query.root));
    } catch (error) {
      return discoveryFail(res, error);
    }
  });

  router.put('/api/projects/discovery-consent', (req, res) => {
    try {
      return res.json({ consent: discoveryConsent.write(req.body) });
    } catch (error) {
      return discoveryFail(res, error);
    }
  });

  router.get('/api/projects/prefix-suggestion', (req, res) => write(res, () => ({
    prefix: projects.suggestPrefix(req.query.name),
  })));

  router.get('/api/projects', (req, res) => {
    try {
      return res.json(projects.list(req.query.archived === 'all'));
    } catch (error) {
      return fail(res, error);
    }
  });

  router.post('/api/projects', (req, res) => write(res, () => (
    projects.present(projects.create({
      name: req.body?.name,
      ...(req.body?.prefix !== undefined ? { prefix: req.body.prefix } : {}),
      ...(req.body?.folder !== undefined ? { folder: req.body.folder } : {}),
      ...(req.body?.description !== undefined ? { description: req.body.description } : {}),
      ...(req.body?.repo !== undefined ? { repo: req.body.repo } : {}),
    }))
  ), 201));

  router.patch('/api/projects/:id', (req, res) => write(res, () => {
    const body = req.body || {};
    const allowed = ['name', 'prefix', 'description'];
    const keys = Object.keys(body);
    if (!keys.length || keys.some(key => !allowed.includes(key))) {
      const error = new Error('provide only name, prefix, or description');
      error.statusCode = 400;
      error.code = 'invalid_project_update';
      throw error;
    }
    return projects.present(projects.update(req.params.id, body));
  }));

  router.post('/api/projects/:id/archive', (req, res) => write(res, () => (
    projects.present(projects.setArchived(req.params.id, req.body?.archived))
  )));

  router.post('/api/projects/:id/repos', (req, res) => write(res, () => (
    projects.present(projects.addRepo(req.params.id, req.body?.path))
  )));

  router.delete('/api/projects/:id/repos', (req, res) => write(res, () => (
    projects.present(projects.removeRepo(req.params.id, req.body?.path))
  )));

  return router;
}

module.exports = { createProjectsRouter };
