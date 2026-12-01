UPDATE settings
SET value = json_insert(value, '$.tags[#]', 'debt')
WHERE key = 'master_data'
  AND CASE
    WHEN NOT json_valid(value) THEN 0
    WHEN json_type(value, '$.tags') IS NOT 'array' THEN 0
    WHEN json_array_length(value, '$.tags') = 0 THEN 0
    ELSE NOT EXISTS (
      SELECT 1
      FROM json_each(settings.value, '$.tags') AS tag
      WHERE tag.type = 'text' AND lower(trim(tag.value)) = 'debt'
    )
  END;
