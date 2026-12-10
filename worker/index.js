// Everything is a static asset; the frontend's demo mode answers /api/* itself.
export default {
  fetch: (request, env) => env.ASSETS.fetch(request),
};
