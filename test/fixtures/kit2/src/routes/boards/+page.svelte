<script>
	import { feed, list } from '$live/boards';
</script>
<button onclick={() => list()}>{feed.current?.length ?? 'connecting'}</button>
