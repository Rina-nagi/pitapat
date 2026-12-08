// routes/meetings.js — HTTP and SSE protocol for human-started meeting rooms.

const express = require('express');
const { createMeetingPages } = require('../lib/meeting-pages');

function errorStatus(error) {
  if (error.code === 'message_not_found') return 404;
  if (error instanceof TypeError) return 400;
  if (error.code === 'meeting_not_found' || error.code === 'meeting_request_not_found'
      || error.code === 'unknown_window') return 404;
  if (error.code === 'meeting_initiator_required') return 403;
  if (error.code && error.code.startsWith('meeting_')) return 409;
  if (error.code === 'terminal_meeting_unsupported') return 409;
  return 500;
}

function createMeetingsRouter({ meetings, requireToken }) {
  const router = express.Router();
  const pages = createMeetingPages(meetings);
  router.use(requireToken);

  const respond = (res, action, status = 200) => {
    try {
      return res.status(status).json(action());
    } catch (error) {
      return res.status(errorStatus(error)).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
  };

  router.get('/api/meetings', (req, res) => respond(res, () => pages.list(req.query)));

  router.get('/api/meeting-requests', (req, res) => res.json({
    requests: meetings.listPendingMeetingRequests(),
  }));

  router.get('/api/meeting-requests/resolved', (req, res) => res.json({
    requests: meetings.listResolvedMeetingRequests(req.query.limit),
  }));

  router.get('/api/meeting-requests/:id', (req, res) => respond(res, () => ({
    request: meetings.requireMeetingRequest(req.params.id),
  })));

  router.post('/api/meeting-requests', (req, res) => respond(res, () => ({
    request: meetings.requestMeeting(req.body || {}),
  }), 201));

  router.post('/api/meeting-requests/:id/approve', (req, res) => respond(res, () => (
    meetings.approveMeetingRequest(req.params.id, req.body || {})
  )));

  router.post('/api/meeting-requests/:id/reject', (req, res) => respond(res, () => ({
    request: meetings.rejectMeetingRequest(req.params.id, req.body && req.body.reason),
  })));

  router.post('/api/meetings', (req, res) => respond(res, () => ({
    meeting: meetings.create(req.body || {}),
  }), 201));

  router.patch('/api/meetings/:id', (req, res) => respond(res, () => ({
    meeting: meetings.rename(req.params.id, req.body && req.body.topic),
  })));

  router.post('/api/meetings/:id/members', (req, res) => respond(res, () => ({
    meeting: meetings.addMember(req.params.id, req.body && req.body.member),
  })));

  router.delete('/api/meetings/:id/members/:windowId', (req, res) => respond(res, () => ({
    meeting: meetings.removeMember(req.params.id, req.params.windowId),
  })));

  router.get('/api/meetings/:id/history', (req, res) => respond(res, () => (
    pages.history(req.params.id, req.query.limit, req.query.before, req.query)
  )));

  router.get('/api/meetings/:id/events', (req, res) => {
    let remove;
    try {
      remove = meetings.addClient(req.params.id, res);
    } catch (error) {
      return res.status(errorStatus(error)).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('data: {"type":"connected"}\n\n');
    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch { /* close handler owns cleanup */ }
    }, 15_000);
    req.on('close', () => { clearInterval(heartbeat); remove(); });
    return undefined;
  });

  router.post('/api/meetings/:id/chat', (req, res) => respond(res, () => (
    meetings.postHuman(req.params.id, req.body && req.body.message)
  )));

  router.post('/api/meetings/:id/post', (req, res) => respond(res, () => (
    meetings.postMember(req.params.id, req.body && req.body.sender, req.body && req.body.content)
  )));

  router.post('/api/meetings/:id/pause', (req, res) => respond(res, () => ({
    meeting: meetings.pause(req.params.id),
  })));

  router.post('/api/meetings/:id/close', (req, res) => respond(res, () => ({
    meeting: meetings.close(req.params.id, req.body && req.body.scribe),
  })));

  router.post('/api/meetings/:id/end', (req, res) => respond(res, () => (
    meetings.end(req.params.id, (req.body && req.body.sender) || 'human', req.body && req.body.conclusion)
  )));

  router.post('/api/meetings/:id/archive', (req, res) => respond(res, () => (
    meetings.archive(req.params.id)
  )));

  return router;
}

module.exports = { createMeetingsRouter };
