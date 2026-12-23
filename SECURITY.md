# Security

Please report a security problem in this action or in the ZuvoSign API to hello@zuvosign.com with the word
"Security" in the subject. Do not open a public issue for it. We answer within a few working days.

Good to know when you use the action:

* Keep your API key in a repository or organisation secret, never in the workflow file. The action hides it in the
  log on its first line.
* Pin the action to a full commit SHA in workflows that matter, and update it on purpose.
* Do not run it on `pull_request_target` with code from a fork: that code could read the key.
* A live key (`zs_live_`) emails real people. The action refuses one unless the step says `live: true`.
* Every input reaches the script through the environment, never pasted into a shell line, so a title or a name
  cannot run as a command.
* The key is sent only over https to the API address (plain http only to localhost, for tests), and never follows a
  redirect.
