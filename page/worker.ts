import page from "./page.html";
import { serve, type Env } from "./serve.ts";

export default {
  fetch: (request, env, ctx) => serve(request, env, ctx.access, page),
} satisfies ExportedHandler<Env>;
