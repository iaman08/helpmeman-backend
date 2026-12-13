// Mentee onboarding tracks. Category slugs must stay aligned with the mentor
// tracks (detectCategorySlug in services/mentorOnboarding.service.js) so that
// mentee recommendations match mentors in the same categories.
const TRACKS = {
  NEET: {
    label: 'NEET & Medical',
    categorySlugs: ['medical-neet'],
    stages: ['Class 11', 'Class 12', 'Dropper', 'MBBS student (NEET-PG / NExT prep)', 'Other'],
    topics: ['Physics', 'Chemistry', 'Biology', 'Study planning', 'Mock test analysis', 'Revision strategy', 'Stress & motivation', 'Counselling & college choice', 'NEET-PG strategy'],
  },
  JEE: {
    label: 'JEE & Engineering',
    categorySlugs: ['jee-neet-prep'],
    stages: ['Class 11', 'Class 12', 'Dropper', 'Engineering student', 'Other'],
    topics: ['Physics', 'Chemistry', 'Mathematics', 'Study planning', 'Mock test analysis', 'Revision strategy', 'Stress & motivation', 'JoSAA counselling & college choice'],
  },
  LAW: {
    label: 'Law & CLAT',
    categorySlugs: ['law'],
    stages: ['Class 11', 'Class 12', 'Dropper', 'Law student', 'Other'],
    topics: ['English & comprehension', 'Current affairs & GK', 'Legal reasoning', 'Logical reasoning', 'Quantitative techniques', 'Mock test analysis', 'NLU selection', 'Law career guidance'],
  },
  CAREER: {
    label: 'Career & Placements',
    categorySlugs: ['general-mentorship', 'campus-placements', 'faang'],
    stages: ['College student (1st-2nd year)', 'College student (3rd-4th year)', 'Recent graduate', 'Working professional', 'Other'],
    topics: ['Resume review', 'Interview prep', 'DSA & coding', 'System design', 'Internships', 'Career switch', 'Higher studies', 'Startups'],
  },
};

const TRACK_KEYS = Object.keys(TRACKS);
const STEPS = ['track', 'stage', 'goals', 'topics', 'preferences'];
const REQUIRED_STEPS = ['track', 'stage'];
const LANGUAGES = ['English', 'Hindi', 'Bengali', 'Tamil', 'Telugu', 'Marathi', 'Gujarati', 'Kannada', 'Malayalam', 'Punjabi', 'Odia'];
// Upper bound per session in paise (Mentor.pricePerSession is stored in paise). null = no limit.
const BUDGET_OPTIONS = [50000, 100000, 200000, null];
const MAX_FREE_TEXT = 1000;
const MAX_SCORE_TEXT = 100;

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function stringList(value, allowed, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw badRequest(`${field} must be a list`);
  const items = [...new Set(value.map(item => item.trim()))];
  if (items.some(item => !allowed.includes(item))) throw badRequest(`Choose ${field} from the available options`);
  return items;
}

function optionalText(value, max, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw badRequest(`${field} must be text`);
  const text = value.trim();
  if (text.length > max) throw badRequest(`Keep ${field} under ${max} characters`);
  return text || null;
}

// Validates one step's input against the saved profile and returns the
// normalized fields to persist. Throws errors with statusCode 400.
function validateStep(step, input, profile = {}, now = new Date()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('Invalid step data');
  const track = TRACKS[profile?.track];

  switch (step) {
    case 'track': {
      if (!TRACK_KEYS.includes(input.track)) throw badRequest('Choose what you are preparing for');
      // Switching tracks invalidates track-specific answers.
      return input.track === profile?.track
        ? { track: input.track }
        : { track: input.track, stage: null, helpTopics: [] };
    }
    case 'stage': {
      if (!track) throw badRequest('Choose a track first');
      if (!track.stages.includes(input.stage)) throw badRequest('Choose your current stage');
      return { stage: input.stage };
    }
    case 'goals': {
      const year = now.getFullYear();
      let targetYear = null;
      if (input.targetYear !== undefined && input.targetYear !== null && input.targetYear !== '') {
        targetYear = Number(input.targetYear);
        if (!Number.isInteger(targetYear) || targetYear < year || targetYear > year + 6) {
          throw badRequest(`Target year must be between ${year} and ${year + 6}`);
        }
      }
      return { targetYear, currentScore: optionalText(input.currentScore, MAX_SCORE_TEXT, 'score') };
    }
    case 'topics': {
      if (!track) throw badRequest('Choose a track first');
      return {
        helpTopics: stringList(input.helpTopics, track.topics, 'topics'),
        freeText: optionalText(input.freeText, MAX_FREE_TEXT, 'your description'),
      };
    }
    case 'preferences': {
      const budgetMax = input.budgetMax === undefined ? null : input.budgetMax;
      if (!BUDGET_OPTIONS.includes(budgetMax)) throw badRequest('Choose a budget from the available options');
      return { languages: stringList(input.languages, LANGUAGES, 'languages'), budgetMax };
    }
    default:
      throw badRequest('Unknown onboarding step');
  }
}

function isReadyToComplete(profile) {
  const track = TRACKS[profile?.track];
  return Boolean(track && track.stages.includes(profile.stage));
}

module.exports = {
  TRACKS, TRACK_KEYS, STEPS, REQUIRED_STEPS, LANGUAGES, BUDGET_OPTIONS,
  MAX_FREE_TEXT, MAX_SCORE_TEXT, validateStep, isReadyToComplete,
};
