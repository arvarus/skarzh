<script lang="ts">
  import { onMount } from "svelte";
  import ConfirmResetDialog from "#lib/components/ConfirmResetDialog.svelte";
  import LoadingScreen from "#lib/components/LoadingScreen.svelte";
  import LibraryScreen from "#lib/components/LibraryScreen.svelte";
  import StartupScreen from "#lib/components/StartupScreen.svelte";
  import StatusErrorScreen from "#lib/components/StatusErrorScreen.svelte";
  import UnreadableScreen from "#lib/components/UnreadableScreen.svelte";
  import Wizard from "#lib/components/Wizard.svelte";
  import { SessionFlow } from "#lib/session-flow.svelte.ts";

  // A full reload always starts again here, from `session_status`.
  const flow = new SessionFlow();

  onMount(() => {
    void flow.start();
  });

  const screen = $derived(flow.screen);
</script>

<main>
  {#if screen.kind === "loading"}
    <LoadingScreen />
  {:else if screen.kind === "error"}
    <StatusErrorScreen error={screen.error} onRetry={() => flow.retry()} />
  {:else if screen.kind === "wizard"}
    <Wizard onCreated={(session) => flow.sessionCreated(session)} />
  {:else if screen.kind === "startup"}
    <StartupScreen
      summary={screen.summary}
      pathTemplate={screen.pathTemplate}
      resuming={flow.resuming}
      resumeError={flow.resumeError}
      onResume={() => flow.resume()}
      onNewSession={() => flow.requestReset()}
    />
  {:else if screen.kind === "unreadable"}
    <UnreadableScreen
      reason={screen.reason}
      onNewSession={() => flow.requestReset()}
    />
  {:else}
    <LibraryScreen session={screen.session} />
  {/if}

  {#if flow.confirmingReset}
    <ConfirmResetDialog
      pending={flow.resetting}
      error={flow.resetError}
      onConfirm={() => flow.confirmReset()}
      onCancel={() => flow.cancelReset()}
    />
  {/if}
</main>
