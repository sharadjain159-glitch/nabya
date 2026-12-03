import React, {useState} from 'react';

export function CatalogImage({src,alt,className}:{src?:string;alt:string;className?:string}) {
  const [failed,setFailed]=useState<string|null>(null);
  const valid = Boolean(src && (/^https?:\/\//i.test(src) || /^\/(?!\/)/.test(src)));
  if (!valid || failed === src) {
    const initials=alt.trim().split(/\s+/).slice(0,2).map(word=>word[0]).join('').toLocaleUpperCase('en-AU');
    return <div role="img" data-catalog-placeholder aria-label={`${alt}: photo unavailable`} className={`${className ?? ''} flex items-center justify-center bg-muted text-primary`}><span aria-hidden="true" className="font-display text-3xl font-medium">{initials}</span></div>;
  }
  return <img src={src} alt={alt} className={className} loading="lazy" onError={()=>setFailed(src!)} />;
}
