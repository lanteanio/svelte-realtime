// @ts-check
// Where the topics of a stream come from: here, the full topics of the adapter.
// A build puts managed-topics.js in the place of raw-topics.js when the
// installed adapter has topics without the code for those a page subscribes.
export { addTopics, readTopic, setManaged } from './raw-topics.js';
