const service = require('../services/menteeOnboarding.service');

function handle(action) {
  return async (req, res) => {
    try {
      res.json(await action(req));
    } catch (error) {
      const status = error.statusCode || 500;
      if (status >= 500) console.error('[MenteeOnboarding] Request failed:', error);
      res.status(status).json({ error: status >= 500 ? 'Could not update your onboarding. Please try again.' : error.message });
    }
  };
}

const status = handle(req => service.getState(req.user.id));
const saveStep = handle(req => service.saveStep(req.user.id, req.body?.step, req.body?.data));
const complete = handle(req => service.complete(req.user.id));
const skip = handle(req => service.skip(req.user.id));
const recommendations = handle(req => service.recommendations(req.user.id, req.query.limit));

module.exports = { status, saveStep, complete, skip, recommendations };
