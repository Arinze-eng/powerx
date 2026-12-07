# Simulation history

When a signed-in user starts a simulation from the editor, PowerX stores a private workspace snapshot for that account in PostgreSQL. A compile action by itself does not create a history entry; the editor captures the snapshot at the simulation-start action. The snapshot includes the circuit components and wires, board settings, source files, and the active board. The history list shows the run time and board and can restore that workspace into the editor.

History entries are owned by the authenticated user and cannot be read by another account. The database creates a `simulation_history` table on first use, with an index by account and newest run. Entries are not automatically pruned. A single snapshot is limited to 5 MB; compiled binaries and runtime output are not stored. The snapshot preserves the project inputs needed to re-run, rather than serial or oscilloscope output from the prior session.

Users must be signed in and the backend must have its existing `AUTH_DATABASE_URL` configured. If a user is not signed in, simulation continues to work but no server-side history is recorded. Restoring a history item replaces the workspace currently open in the editor, so the UI asks for confirmation first.
