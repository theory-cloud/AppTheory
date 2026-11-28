"use strict";
/**
 * Shared helpers for the CloudWatch Metrics Insights queries AppTheory constructs
 * issue over its own EMF schema.
 *
 * AppTheory owns the dimension tuples it emits, so a construct that alarms or
 * graphs those metrics has to name the emitted tuple exactly: Metrics Insights
 * `FROM SCHEMA(...)` matches only a metric whose dimension set is exactly the
 * listed set, and a query that names a dimension the runtime does not emit
 * silently returns no data. Keeping the query construction in one place is what
 * makes that rule checkable instead of per-construct folklore.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.escapeDoubleQuoted = escapeDoubleQuoted;
exports.escapeSingleQuoted = escapeSingleQuoted;
exports.metricInsightsQuery = metricInsightsQuery;
exports.normalized = normalized;
/** Escapes a value that will be placed inside a double-quoted identifier. */
function escapeDoubleQuoted(input) {
    return String(input).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
/** Escapes a value that will be placed inside a single-quoted literal. */
function escapeSingleQuoted(input) {
    return String(input).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}
/**
 * Builds a Metrics Insights aggregate query over one AppTheory EMF metric.
 *
 * `dimensions` are the schema dimensions the runtime emits for that metric, in
 * the order the runtime declares them. `filters` are the values to constrain;
 * an empty filter set constrains nothing but the schema, which is the intended
 * "every value of this dimension" shape.
 */
function metricInsightsQuery(namespace, dimensions, metricName, aggregate, filters) {
    const where = Object.entries(filters)
        .map(([key, value]) => {
        if (Array.isArray(value)) {
            const items = value.map((item) => `'${escapeSingleQuoted(item)}'`);
            return `${key} IN (${items.join(", ")})`;
        }
        return `${key} = '${escapeSingleQuoted(String(value))}'`;
    })
        .filter(Boolean)
        .join(" AND ");
    return [
        `SELECT ${aggregate}(${metricName})`,
        `FROM SCHEMA("${escapeDoubleQuoted(namespace)}", ${dimensions.join(", ")})`,
        where ? `WHERE ${where}` : "",
    ]
        .filter(Boolean)
        .join(" ");
}
/** Trims a configured dimension value, falling back when it is blank. */
function normalized(input, fallback) {
    const value = String(input ?? "").trim();
    return value || fallback;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWV0cmljLWluc2lnaHRzLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsibWV0cmljLWluc2lnaHRzLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7QUFBQTs7Ozs7Ozs7OztHQVVHOztBQUdILGdEQUVDO0FBR0QsZ0RBRUM7QUFVRCxrREEwQkM7QUFHRCxnQ0FHQztBQWxERCw2RUFBNkU7QUFDN0UsU0FBZ0Isa0JBQWtCLENBQUMsS0FBYTtJQUM5QyxPQUFPLE1BQU0sQ0FBQyxLQUFLLENBQUMsQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLE1BQU0sQ0FBQyxDQUFDLE9BQU8sQ0FBQyxJQUFJLEVBQUUsS0FBSyxDQUFDLENBQUM7QUFDbkUsQ0FBQztBQUVELDBFQUEwRTtBQUMxRSxTQUFnQixrQkFBa0IsQ0FBQyxLQUFhO0lBQzlDLE9BQU8sTUFBTSxDQUFDLEtBQUssQ0FBQyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsTUFBTSxDQUFDLENBQUMsT0FBTyxDQUFDLElBQUksRUFBRSxLQUFLLENBQUMsQ0FBQztBQUNuRSxDQUFDO0FBRUQ7Ozs7Ozs7R0FPRztBQUNILFNBQWdCLG1CQUFtQixDQUNqQyxTQUFpQixFQUNqQixVQUE2QixFQUM3QixVQUFrQixFQUNsQixTQUF3QixFQUN4QixPQUE2RDtJQUU3RCxNQUFNLEtBQUssR0FBRyxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQztTQUNsQyxHQUFHLENBQUMsQ0FBQyxDQUFDLEdBQUcsRUFBRSxLQUFLLENBQUMsRUFBRSxFQUFFO1FBQ3BCLElBQUksS0FBSyxDQUFDLE9BQU8sQ0FBQyxLQUFLLENBQUMsRUFBRSxDQUFDO1lBQ3pCLE1BQU0sS0FBSyxHQUFJLEtBQTJCLENBQUMsR0FBRyxDQUM1QyxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsSUFBSSxrQkFBa0IsQ0FBQyxJQUFJLENBQUMsR0FBRyxDQUMxQyxDQUFDO1lBQ0YsT0FBTyxHQUFHLEdBQUcsUUFBUSxLQUFLLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUM7UUFDM0MsQ0FBQztRQUNELE9BQU8sR0FBRyxHQUFHLE9BQU8sa0JBQWtCLENBQUMsTUFBTSxDQUFDLEtBQUssQ0FBQyxDQUFDLEdBQUcsQ0FBQztJQUMzRCxDQUFDLENBQUM7U0FDRCxNQUFNLENBQUMsT0FBTyxDQUFDO1NBQ2YsSUFBSSxDQUFDLE9BQU8sQ0FBQyxDQUFDO0lBQ2pCLE9BQU87UUFDTCxVQUFVLFNBQVMsSUFBSSxVQUFVLEdBQUc7UUFDcEMsZ0JBQWdCLGtCQUFrQixDQUFDLFNBQVMsQ0FBQyxNQUFNLFVBQVUsQ0FBQyxJQUFJLENBQUMsSUFBSSxDQUFDLEdBQUc7UUFDM0UsS0FBSyxDQUFDLENBQUMsQ0FBQyxTQUFTLEtBQUssRUFBRSxDQUFDLENBQUMsQ0FBQyxFQUFFO0tBQzlCO1NBQ0UsTUFBTSxDQUFDLE9BQU8sQ0FBQztTQUNmLElBQUksQ0FBQyxHQUFHLENBQUMsQ0FBQztBQUNmLENBQUM7QUFFRCx5RUFBeUU7QUFDekUsU0FBZ0IsVUFBVSxDQUFDLEtBQXlCLEVBQUUsUUFBZ0I7SUFDcEUsTUFBTSxLQUFLLEdBQUcsTUFBTSxDQUFDLEtBQUssSUFBSSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztJQUN6QyxPQUFPLEtBQUssSUFBSSxRQUFRLENBQUM7QUFDM0IsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbIi8qKlxuICogU2hhcmVkIGhlbHBlcnMgZm9yIHRoZSBDbG91ZFdhdGNoIE1ldHJpY3MgSW5zaWdodHMgcXVlcmllcyBBcHBUaGVvcnkgY29uc3RydWN0c1xuICogaXNzdWUgb3ZlciBpdHMgb3duIEVNRiBzY2hlbWEuXG4gKlxuICogQXBwVGhlb3J5IG93bnMgdGhlIGRpbWVuc2lvbiB0dXBsZXMgaXQgZW1pdHMsIHNvIGEgY29uc3RydWN0IHRoYXQgYWxhcm1zIG9yXG4gKiBncmFwaHMgdGhvc2UgbWV0cmljcyBoYXMgdG8gbmFtZSB0aGUgZW1pdHRlZCB0dXBsZSBleGFjdGx5OiBNZXRyaWNzIEluc2lnaHRzXG4gKiBgRlJPTSBTQ0hFTUEoLi4uKWAgbWF0Y2hlcyBvbmx5IGEgbWV0cmljIHdob3NlIGRpbWVuc2lvbiBzZXQgaXMgZXhhY3RseSB0aGVcbiAqIGxpc3RlZCBzZXQsIGFuZCBhIHF1ZXJ5IHRoYXQgbmFtZXMgYSBkaW1lbnNpb24gdGhlIHJ1bnRpbWUgZG9lcyBub3QgZW1pdFxuICogc2lsZW50bHkgcmV0dXJucyBubyBkYXRhLiBLZWVwaW5nIHRoZSBxdWVyeSBjb25zdHJ1Y3Rpb24gaW4gb25lIHBsYWNlIGlzIHdoYXRcbiAqIG1ha2VzIHRoYXQgcnVsZSBjaGVja2FibGUgaW5zdGVhZCBvZiBwZXItY29uc3RydWN0IGZvbGtsb3JlLlxuICovXG5cbi8qKiBFc2NhcGVzIGEgdmFsdWUgdGhhdCB3aWxsIGJlIHBsYWNlZCBpbnNpZGUgYSBkb3VibGUtcXVvdGVkIGlkZW50aWZpZXIuICovXG5leHBvcnQgZnVuY3Rpb24gZXNjYXBlRG91YmxlUXVvdGVkKGlucHV0OiBzdHJpbmcpOiBzdHJpbmcge1xuICByZXR1cm4gU3RyaW5nKGlucHV0KS5yZXBsYWNlKC9cXFxcL2csIFwiXFxcXFxcXFxcIikucmVwbGFjZSgvXCIvZywgJ1xcXFxcIicpO1xufVxuXG4vKiogRXNjYXBlcyBhIHZhbHVlIHRoYXQgd2lsbCBiZSBwbGFjZWQgaW5zaWRlIGEgc2luZ2xlLXF1b3RlZCBsaXRlcmFsLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGVzY2FwZVNpbmdsZVF1b3RlZChpbnB1dDogc3RyaW5nKTogc3RyaW5nIHtcbiAgcmV0dXJuIFN0cmluZyhpbnB1dCkucmVwbGFjZSgvXFxcXC9nLCBcIlxcXFxcXFxcXCIpLnJlcGxhY2UoLycvZywgXCJcXFxcJ1wiKTtcbn1cblxuLyoqXG4gKiBCdWlsZHMgYSBNZXRyaWNzIEluc2lnaHRzIGFnZ3JlZ2F0ZSBxdWVyeSBvdmVyIG9uZSBBcHBUaGVvcnkgRU1GIG1ldHJpYy5cbiAqXG4gKiBgZGltZW5zaW9uc2AgYXJlIHRoZSBzY2hlbWEgZGltZW5zaW9ucyB0aGUgcnVudGltZSBlbWl0cyBmb3IgdGhhdCBtZXRyaWMsIGluXG4gKiB0aGUgb3JkZXIgdGhlIHJ1bnRpbWUgZGVjbGFyZXMgdGhlbS4gYGZpbHRlcnNgIGFyZSB0aGUgdmFsdWVzIHRvIGNvbnN0cmFpbjtcbiAqIGFuIGVtcHR5IGZpbHRlciBzZXQgY29uc3RyYWlucyBub3RoaW5nIGJ1dCB0aGUgc2NoZW1hLCB3aGljaCBpcyB0aGUgaW50ZW5kZWRcbiAqIFwiZXZlcnkgdmFsdWUgb2YgdGhpcyBkaW1lbnNpb25cIiBzaGFwZS5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIG1ldHJpY0luc2lnaHRzUXVlcnkoXG4gIG5hbWVzcGFjZTogc3RyaW5nLFxuICBkaW1lbnNpb25zOiByZWFkb25seSBzdHJpbmdbXSxcbiAgbWV0cmljTmFtZTogc3RyaW5nLFxuICBhZ2dyZWdhdGU6IFwiTUFYXCIgfCBcIlNVTVwiLFxuICBmaWx0ZXJzOiBSZWFkb25seTxSZWNvcmQ8c3RyaW5nLCBzdHJpbmcgfCByZWFkb25seSBzdHJpbmdbXT4+LFxuKTogc3RyaW5nIHtcbiAgY29uc3Qgd2hlcmUgPSBPYmplY3QuZW50cmllcyhmaWx0ZXJzKVxuICAgIC5tYXAoKFtrZXksIHZhbHVlXSkgPT4ge1xuICAgICAgaWYgKEFycmF5LmlzQXJyYXkodmFsdWUpKSB7XG4gICAgICAgIGNvbnN0IGl0ZW1zID0gKHZhbHVlIGFzIHJlYWRvbmx5IHN0cmluZ1tdKS5tYXAoXG4gICAgICAgICAgKGl0ZW0pID0+IGAnJHtlc2NhcGVTaW5nbGVRdW90ZWQoaXRlbSl9J2AsXG4gICAgICAgICk7XG4gICAgICAgIHJldHVybiBgJHtrZXl9IElOICgke2l0ZW1zLmpvaW4oXCIsIFwiKX0pYDtcbiAgICAgIH1cbiAgICAgIHJldHVybiBgJHtrZXl9ID0gJyR7ZXNjYXBlU2luZ2xlUXVvdGVkKFN0cmluZyh2YWx1ZSkpfSdgO1xuICAgIH0pXG4gICAgLmZpbHRlcihCb29sZWFuKVxuICAgIC5qb2luKFwiIEFORCBcIik7XG4gIHJldHVybiBbXG4gICAgYFNFTEVDVCAke2FnZ3JlZ2F0ZX0oJHttZXRyaWNOYW1lfSlgLFxuICAgIGBGUk9NIFNDSEVNQShcIiR7ZXNjYXBlRG91YmxlUXVvdGVkKG5hbWVzcGFjZSl9XCIsICR7ZGltZW5zaW9ucy5qb2luKFwiLCBcIil9KWAsXG4gICAgd2hlcmUgPyBgV0hFUkUgJHt3aGVyZX1gIDogXCJcIixcbiAgXVxuICAgIC5maWx0ZXIoQm9vbGVhbilcbiAgICAuam9pbihcIiBcIik7XG59XG5cbi8qKiBUcmltcyBhIGNvbmZpZ3VyZWQgZGltZW5zaW9uIHZhbHVlLCBmYWxsaW5nIGJhY2sgd2hlbiBpdCBpcyBibGFuay4gKi9cbmV4cG9ydCBmdW5jdGlvbiBub3JtYWxpemVkKGlucHV0OiBzdHJpbmcgfCB1bmRlZmluZWQsIGZhbGxiYWNrOiBzdHJpbmcpOiBzdHJpbmcge1xuICBjb25zdCB2YWx1ZSA9IFN0cmluZyhpbnB1dCA/PyBcIlwiKS50cmltKCk7XG4gIHJldHVybiB2YWx1ZSB8fCBmYWxsYmFjaztcbn1cbiJdfQ==