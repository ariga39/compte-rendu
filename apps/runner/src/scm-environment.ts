import { credentialKeys as github } from '@compte-rendu/scm-github/runner';
import { credentialKeys as gitea } from '@compte-rendu/scm-gitea/runner';
import { withoutScmEnvironment } from '@compte-rendu/scm/runner';
export const hostEnvironment = () => withoutScmEnvironment([...github, ...gitea]);
