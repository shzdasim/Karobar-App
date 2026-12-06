import React from 'react';
import Select from 'react-select';

export default function FieldSelect({
  options = [],
  value = '',
  onChange,
  placeholder = 'Select...',
  isClearable = false,
  isDisabled = false,
  isSearchable = true,
  className = '',
}) {
  const selected = options.find((o) => String(o.value) === String(value)) || null;

  return (
    <Select
      className={className}
      classNamePrefix="react-select"
      options={options}
      value={selected}
      onChange={(opt) => onChange && onChange(opt ? opt.value : '')}
      placeholder={placeholder}
      isClearable={isClearable}
      isDisabled={isDisabled}
      isSearchable={isSearchable}
      menuPortalTarget={typeof document !== 'undefined' ? document.body : null}
      menuPosition="fixed"
      styles={{
        menuPortal: (base) => ({ ...base, zIndex: 9999 }),
        control: (base) => ({ ...base, minHeight: '34px', fontSize: '12px' }),
        option: (base) => ({ ...base, fontSize: '12px' }),
      }}
    />
  );
}
