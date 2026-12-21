import React from 'react';
import { cn } from '@/lib/utils';
import {
  Anchor,
  ArrowRightLeft,
  Banknote,
  Globe,
  Percent,
  ShieldCheck,
  Wallet,
  type LucideIcon,
} from 'lucide-react';

const CARD_ICONS: Record<string, LucideIcon> = {
  Anchor,
  ArrowRightLeft,
  Banknote,
  Globe,
  Percent,
  ShieldCheck,
  Wallet,
};

interface CardProps {
  title: string;
  description: string;
  iconName?: string;
  className?: string;
}

export const Card: React.FC<CardProps> = ({ title, description, iconName, className }) => {
  const Icon = iconName ? CARD_ICONS[iconName] : null;

  return (
    <div className={cn("p-6 rounded-xl bg-white shadow-sm border border-neutral-gray/20 hover:shadow-md transition-shadow", className)}>
      {Icon && (
        <div className="w-12 h-12 rounded-lg bg-navy/5 flex items-center justify-center mb-4">
          <Icon className="w-6 h-6 text-navy" />
        </div>
      )}
      <h3 className="text-xl font-bold font-heading text-navy mb-2">{title}</h3>
      <p className="text-neutral-gray leading-relaxed">{description}</p>
    </div>
  );
};
