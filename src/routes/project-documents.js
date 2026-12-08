const express = require('express');
const { createFeatureMapDocument } = require('../lib/feature-map-document');
const { createHomeProject, homeKeyRejected } = require('../lib/home-data-shape');

function createProjectDocumentsRouter({ projects, registry, requireToken, store, isCancelClose, logbook, homeBridge }) {
  const featureMap = createFeatureMapDocument({
    store, registry, documents: projects, isCancelClose,
    log: (error, project) => logbook?.append({
      level: 'warn', kind: 'projects', text: `feature-map.md 生成失败（${project}）：${error.message}`,
    }),
  });
  const router = express.Router();
  router.use('/api/project-tree', requireToken);
  // 她那版（有家、家不是另一台壳子）的项目在服务器上：文件面板这条入口建出来的是服务器那一项加本机
  // 文档文件夹。成员机（家是另一台壳子）和通用版照旧只建本机名册那一行。
  const homeProjects = Boolean(homeBridge) && homeBridge.config?.kind !== 'mousecrew';

  const respond = async (res, action, status = 200) => {
    try {
      return res.status(status).json(await action());
    } catch (error) {
      const rejected = homeKeyRejected(error);
      if (rejected) return res.status(rejected.status).json(rejected.body);
      // 说不清 / 家里连不上时人话优先：服务器的 {error:'internal'} 这类不能当成她要看到的回话。
      if (error.unclear || error.offline) return res.status(error.statusCode || 502).json({ error: error.message });
      const body = error.upstreamBody;
      if (body) {
        return res.status(error.statusCode).json({
          error: body.detail || body.error || error.code,
          ...(typeof body.error === 'string' ? { code: body.error } : {}),
          ...(body.suggestion ? { suggestion: body.suggestion } : {}),
        });
      }
      return res.status(error.statusCode || 500).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.suggestion ? { suggestion: error.suggestion } : {}),
      });
    }
  };

  function createLocalProject(name) {
    const project = registry.create({ name });
    return { project: projects.listProjects().find(row => row.name === project.folder) };
  }

  router.use('/api/project-tree/projects/:project', (req, res, next) => {
    if (!registry.documentProjectAvailable(req.params.project)) return res.status(404).json({
      error: `project "${req.params.project}" was not found`, code: 'project_document_not_found',
    });
    next();
  });

  router.get('/api/project-tree/projects', (_req, res) => respond(res, () => ({
    projects: registry.documentProjects(),
  })));

  router.post('/api/project-tree/projects', (req, res) => respond(res, async () => {
    const name = req.body && req.body.name;
    if (!homeProjects) return createLocalProject(name);
    return { project: await createHomeProject({ documents: projects, homeBridge, name }) };
  }, 201));

  router.get('/api/project-tree/projects/:project/documents/:document', (req, res) => respond(res, () => {
    if (req.params.document === 'feature-map.md') featureMap.generate(req.params.project);
    return { document: projects.readDocument(req.params.project, req.params.document) };
  }));

  router.post('/api/project-tree/projects/:project/documents/:document/confirm', (req, res) => respond(res, () => ({
    document: projects.confirmDocument(
      req.params.project, req.params.document, req.body && req.body.contentHash,
    ),
  })));

  return router;
}

module.exports = { createProjectDocumentsRouter };
