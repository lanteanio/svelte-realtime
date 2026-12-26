<script>
	import { boards, format } from '$lib';
	// Rollup makes an object of all exports for this.
	const { feed } = boards;
</script>
<p>{format(2)} {feed.current?.length ?? 'connecting'}</p>
