"use strict";
/**
 * The `theorycloud_resource_naming.v0.1` section 3 log-source grammar, shared by
 * the derivation and the fixed-name check so the two cannot drift apart.
 *
 * Section 1 defines one logical segment as `[a-z0-9]+(-[a-z0-9]+)*`; section 3
 * names a log group `theorycloud_{namespace}_{app}_{stage}_{logical}`, where the
 * logical source's `/` separators become `_` (one grammar then also satisfies
 * CloudFront's `[\w-]` destination). The remainder of such a name after its
 * bound prefix is therefore `logs`, then one or more logical segments joined
 * with `_`.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.LOG_SOURCE_REMAINDER_RE = exports.LAMBDA_LOG_GROUP_LEAD = exports.LOGICAL_SEGMENT_PATTERN = void 0;
/**
 * One logical-name segment (`[a-z0-9]+(-[a-z0-9]+)*`), the grammar of a
 * namespace, an app id, a stage's siblings and every logical-name segment.
 */
exports.LOGICAL_SEGMENT_PATTERN = "[a-z0-9]+(?:-[a-z0-9]+)*";
/**
 * The Lambda service log-group path lead (contract section 3): the second shape a
 * fixed log-group name may take, `/aws/lambda/{function name}`.
 */
exports.LAMBDA_LOG_GROUP_LEAD = "/aws/lambda/";
/**
 * The remainder of a section 3 log-source name after its bound
 * `theorycloud_{namespace}_{app}_{stage}_` prefix: the literal `logs` segment,
 * then one or more logical segments joined with `_`, and nothing else.
 */
exports.LOG_SOURCE_REMAINDER_RE = new RegExp(`^logs(?:_${exports.LOGICAL_SEGMENT_PATTERN})+$`);
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibG9nLXNvdXJjZS1ncmFtbWFyLmpzIiwic291cmNlcyI6WyJsb2ctc291cmNlLWdyYW1tYXIudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6IjtBQUFBOzs7Ozs7Ozs7O0dBVUc7OztBQUVIOzs7R0FHRztBQUNVLFFBQUEsdUJBQXVCLEdBQUcsMEJBQTBCLENBQUM7QUFFbEU7OztHQUdHO0FBQ1UsUUFBQSxxQkFBcUIsR0FBRyxjQUFjLENBQUM7QUFFcEQ7Ozs7R0FJRztBQUNVLFFBQUEsdUJBQXVCLEdBQUcsSUFBSSxNQUFNLENBQUMsWUFBWSxRQUFBLHVCQUF1QixLQUFLLENBQUMsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbIi8qKlxuICogVGhlIGB0aGVvcnljbG91ZF9yZXNvdXJjZV9uYW1pbmcudjAuMWAgc2VjdGlvbiAzIGxvZy1zb3VyY2UgZ3JhbW1hciwgc2hhcmVkIGJ5XG4gKiB0aGUgZGVyaXZhdGlvbiBhbmQgdGhlIGZpeGVkLW5hbWUgY2hlY2sgc28gdGhlIHR3byBjYW5ub3QgZHJpZnQgYXBhcnQuXG4gKlxuICogU2VjdGlvbiAxIGRlZmluZXMgb25lIGxvZ2ljYWwgc2VnbWVudCBhcyBgW2EtejAtOV0rKC1bYS16MC05XSspKmA7IHNlY3Rpb24gM1xuICogbmFtZXMgYSBsb2cgZ3JvdXAgYHRoZW9yeWNsb3VkX3tuYW1lc3BhY2V9X3thcHB9X3tzdGFnZX1fe2xvZ2ljYWx9YCwgd2hlcmUgdGhlXG4gKiBsb2dpY2FsIHNvdXJjZSdzIGAvYCBzZXBhcmF0b3JzIGJlY29tZSBgX2AgKG9uZSBncmFtbWFyIHRoZW4gYWxzbyBzYXRpc2ZpZXNcbiAqIENsb3VkRnJvbnQncyBgW1xcdy1dYCBkZXN0aW5hdGlvbikuIFRoZSByZW1haW5kZXIgb2Ygc3VjaCBhIG5hbWUgYWZ0ZXIgaXRzXG4gKiBib3VuZCBwcmVmaXggaXMgdGhlcmVmb3JlIGBsb2dzYCwgdGhlbiBvbmUgb3IgbW9yZSBsb2dpY2FsIHNlZ21lbnRzIGpvaW5lZFxuICogd2l0aCBgX2AuXG4gKi9cblxuLyoqXG4gKiBPbmUgbG9naWNhbC1uYW1lIHNlZ21lbnQgKGBbYS16MC05XSsoLVthLXowLTldKykqYCksIHRoZSBncmFtbWFyIG9mIGFcbiAqIG5hbWVzcGFjZSwgYW4gYXBwIGlkLCBhIHN0YWdlJ3Mgc2libGluZ3MgYW5kIGV2ZXJ5IGxvZ2ljYWwtbmFtZSBzZWdtZW50LlxuICovXG5leHBvcnQgY29uc3QgTE9HSUNBTF9TRUdNRU5UX1BBVFRFUk4gPSBcIlthLXowLTldKyg/Oi1bYS16MC05XSspKlwiO1xuXG4vKipcbiAqIFRoZSBMYW1iZGEgc2VydmljZSBsb2ctZ3JvdXAgcGF0aCBsZWFkIChjb250cmFjdCBzZWN0aW9uIDMpOiB0aGUgc2Vjb25kIHNoYXBlIGFcbiAqIGZpeGVkIGxvZy1ncm91cCBuYW1lIG1heSB0YWtlLCBgL2F3cy9sYW1iZGEve2Z1bmN0aW9uIG5hbWV9YC5cbiAqL1xuZXhwb3J0IGNvbnN0IExBTUJEQV9MT0dfR1JPVVBfTEVBRCA9IFwiL2F3cy9sYW1iZGEvXCI7XG5cbi8qKlxuICogVGhlIHJlbWFpbmRlciBvZiBhIHNlY3Rpb24gMyBsb2ctc291cmNlIG5hbWUgYWZ0ZXIgaXRzIGJvdW5kXG4gKiBgdGhlb3J5Y2xvdWRfe25hbWVzcGFjZX1fe2FwcH1fe3N0YWdlfV9gIHByZWZpeDogdGhlIGxpdGVyYWwgYGxvZ3NgIHNlZ21lbnQsXG4gKiB0aGVuIG9uZSBvciBtb3JlIGxvZ2ljYWwgc2VnbWVudHMgam9pbmVkIHdpdGggYF9gLCBhbmQgbm90aGluZyBlbHNlLlxuICovXG5leHBvcnQgY29uc3QgTE9HX1NPVVJDRV9SRU1BSU5ERVJfUkUgPSBuZXcgUmVnRXhwKGBebG9ncyg/Ol8ke0xPR0lDQUxfU0VHTUVOVF9QQVRURVJOfSkrJGApO1xuIl19