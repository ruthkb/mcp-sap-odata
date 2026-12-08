# Changelog

## 0.1.0 — unreleased

- First version: read tools (`odata_service_info`, `odata_list_entity_sets`, `odata_describe_entity`,
  `odata_query`, `odata_get_entity`) and opt-in write tools (`odata_create_entity`,
  `odata_update_entity`, `odata_delete_entity`) for one OData V2 or V4 service.
- Query options validated against `$metadata`, with "did you mean" suggestions.
- Row and byte limits with paging hints.
- Authentication: none, basic, OAuth 2.0 client credentials, API key.
