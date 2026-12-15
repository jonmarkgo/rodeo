<script lang="ts">
	import { enhance } from '$app/forms';
	import { confirmationDialog } from '$lib/actions';

	let { data, form } = $props();
	let sending = $state(false);

	const message = $derived(form ? form.message : data.result);
</script>

<svelte:head>
	<title>Rodeo | MLH</title>
</svelte:head>

<div class="main-content">
	<h2>MLH</h2>
	{#if message}
		<p class="message" role="status">{message}</p>
	{/if}

	{#if data.status === null}
		<p>
			Connect an MLH account to send check-ins to your event on mlh.com as people are scanned at the
			door. The account must be an organizer of the event.
		</p>
		<form method="POST" action="/login/oauth/mlh">
			<button>Connect MLH</button>
		</form>
	{:else}
		{@const status = data.status}
		<p>Connected as <b>{status.account}</b>.</p>
		{#if status.problem}
			<p class="message" role="alert">Could not load events from MLH. {status.problem}</p>
		{/if}
		<div class="buttons">
			<form method="POST" action="/login/oauth/mlh">
				<button class="negative-button">Connect a different account</button>
			</form>
			<form method="POST" action="?/disconnect" use:enhance>
				<button
					class="negative-button"
					use:confirmationDialog={{
						text: 'Disconnect MLH? Check-ins will stop being sent, and these settings will be cleared. Attendance already on MLH stays there.',
						cancel: 'Cancel',
						ok: 'Disconnect',
					}}>Disconnect</button
				>
			</form>
		</div>

		<h3>Settings</h3>
		<form
			class="settings"
			method="POST"
			action="?/save"
			use:enhance={() =>
				({ update }) =>
					update({ reset: false })}
		>
			<label class="checkbox">
				<input type="checkbox" name="enabled" checked={status.enabled} />
				Send check-ins to MLH
			</label>
			<label>
				Event on MLH
				<select name="eventId" value={status.eventId ?? ''}>
					<option value="">Choose an event</option>
					{#each status.events as event}
						<option value={event.id}>
							{event.name}
							{event.startsAt ? `(${event.startsAt.toLocaleDateString('en-US')})` : ''}
						</option>
					{/each}
				</select>
			</label>
			{#if status.sent > 0}
				<label class="checkbox">
					<input type="checkbox" name="startAgain" />
					Start again if I change the event, so everyone who checked in can be sent to the new one
				</label>
			{/if}
			<label>
				Scan that means someone checked in
				<select name="scanAction" value={status.scanAction ?? ''}>
					<option value="">Choose a scan</option>
					{#each data.scanActions as action}
						<option value={action}>{action}</option>
					{/each}
				</select>
			</label>

			<p>
				Choose which application question answers each of these. Only hackers who ticked the sharing
				checkbox are sent.
			</p>
			{#each data.fields as field}
				<label>
					{field.label}
					<select name={field.name} value={status.questions[field.name] ?? ''}>
						<option value=""
							>{field.name === 'agreement' ? 'Choose a checkbox' : "Don't send"}</option
						>
						{#each field.questions as question}
							<option value={question.id}>{question.label}</option>
						{/each}
					</select>
				</label>
			{/each}
			<button>Save</button>
		</form>

		<h3>Check-ins</h3>
		<p>
			{status.sent} sent, {status.waiting.length} waiting, {status.refused.length} refused by MLH.
		</p>
		{#if status.enabled && status.waiting.length > 0}
			<form
				method="POST"
				action="?/sendNow"
				use:enhance={() => {
					sending = true;
					return async ({ update }) => {
						await update();
						sending = false;
					};
				}}
			>
				<button disabled={sending}>{sending ? 'Sending...' : 'Send now'}</button>
			</form>
			<p>MLH accepts about 30 people a minute, so a long list takes a few tries.</p>
		{/if}
		{#if status.waiting.some(({ reason }) => reason)}
			<h4>Waiting to try again</h4>
			<ul>
				{#each status.waiting.filter(({ reason }) => reason) as person}
					<li>{person.email}: {person.reason}</li>
				{/each}
			</ul>
		{/if}
		{#if status.refused.length > 0}
			<h4>Refused by MLH</h4>
			<ul>
				{#each status.refused as person}
					<li>
						{person.email}: {person.reason}
						{#if status.enabled}
							<form method="POST" action="?/retry" use:enhance>
								<input type="hidden" name="userId" value={person.userId} />
								<button class="negative-button" aria-label={`Retry ${person.email}`}>Retry</button>
							</form>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
</div>

<style>
	h2 {
		margin: 1rem 0 0.5rem;
	}

	h3 {
		margin: 2rem 0 0.5rem;
	}

	.message {
		border: 1px solid var(--accent);
		padding: 0.5rem 1rem;
	}

	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	.settings {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.settings button {
		align-self: start;
	}

	label {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		color: var(--accent);
	}

	.checkbox {
		flex-direction: row;
		align-items: center;
		gap: 0;
	}

	select {
		width: 100%;
		max-width: 40rem;
		padding: 0.5rem;
		color: var(--black);
	}

	ul {
		padding-left: 1rem;
		color: var(--accent);
	}

	li form {
		display: inline-block;
		margin-left: 0.5rem;
	}
</style>
