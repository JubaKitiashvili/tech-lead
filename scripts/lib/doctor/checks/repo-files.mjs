// scripts/lib/doctor/checks/repo-files.mjs
// The checks for what the tracked files of the repository do by themselves.
//
// REPO_FILES: Check[]: self-running (what starts on this computer), actions (workflows of GitHub), supabase-rls (tables without
//   row-level security)
import { actions } from './repo-actions.mjs'
import { selfRunning } from './repo-self.mjs'
import { supabaseRls } from './repo-tables.mjs'

export const REPO_FILES = Object.freeze([selfRunning, actions, supabaseRls])
